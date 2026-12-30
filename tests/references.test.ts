import assert from 'node:assert/strict'
import test from 'node:test'
import {createHash} from 'node:crypto'
import type { Catalog } from '../src/host/directory.js'
import { freezeHistory, listReplies, readPage, readReference, referencePreview, summaryReferences } from '../src/host/references.js'
import { previousChat } from '../src/shared/summary.js'
import type { Directory, KunState, Task } from '../src/shared/protocol.js'
import { Tasks } from '../src/host/tasks.js'
import {workflowAccess} from '../src/host/workflow-access.js'

const answer = (seq:number,text:string,interrupted=false) => ({
  type:'assistant/message',seq,time:seq,data:{turn:seq,interrupted,message:{content:[{type:'reasoning',text:'hidden'},{type:'text',text}]}}
})
const exchange = (turn:number,id:string,text:string,response:string) => [
  {type:'turn/start',seq:turn*3,time:turn,data:{turn}},
  {type:'user/message',seq:turn*3+1,time:turn,data:{source:{kind:'user',rpcId:id},content:[{type:'text',text},{type:'text',text:'nested'}]}},
  answer(turn*3+2,response),
]
function fixture() {
  const reads:string[]=[]
  const directory:Directory={workspaces:['Alpha','Beta'].map(id=>({name:id,id,path:id})),sessions:[]}
  const oldTask = (id:string,workspaceId:string,text:string):Task=>({
    id,workspaceId,kind:'chat',chatId:'old',sessionId:'old',acceptedSeq:1,status:'completed',title:text,userLength:text.length,createdAt:1,
  })
  const state:KunState={active:'new',chats:[
    {id:'old',createdAt:1,archivedAt:2,title:'original'},
    {id:'empty',createdAt:2,archivedAt:3,title:'new'},
    {id:'new',createdAt:3,title:'new',greeting:'new'},
  ],tasks:[oldTask('one','Alpha','工作流修复'),oldTask('two','Beta','other')],flowRevision:0,events:[],history:[],
    flows:{workflows:[],runs:[],templates:[]}}
  const long='start'+'a'.repeat(8200)+'MIDDLE'+'b'.repeat(8000)+'end'
  const surface=[answer(1,long),answer(2,'new'),answer(3,'    '),answer(4,'partial',true)]
  const history=[...exchange(1,'one','工作流修复','repair'),...exchange(2,'two','other','secret'),
    {type:'tool/result',time:7,seq:9,data:{text:'private'}}]
  const revoked=new Set<string>()
  const catalog={
    db:{read:()=>state},list:async()=>directory,signal:new AbortController().signal,
    owner:(id:string)=>revoked.has(id) ? undefined : {id:id==='A'?'Alpha':'Beta'},
    assertTarget:async({sessionId}: {sessionId:string})=>{if(revoked.has(sessionId)) throw new Error('不可访问')},
    ctx:{on(){},sessions:{get:()=>undefined},sessionQuery:{
      readSession:async(id:string)=>{reads.push(id);return {events:history}},
      readSurface:async()=>({events:surface}),
    }},
  } as unknown as Catalog
  return {state,directory,catalog,reads,long,surface,history,revoked}
}

test('reply selection is paged, skips empty/interrupted events and pins earlier content independently',async()=>{
  const {catalog,long,surface}=fixture()
  const latest=await listReplies(catalog,'A','Alpha',0,1)
  assert.equal(latest.total,2)
  assert.equal(latest.items[0].seq,2)
  const earlier=await listReplies(catalog,'A','Alpha',latest.nextOffset,1)
  assert.equal(earlier.nextOffset,null)
  assert.equal(earlier.items[0].preview.length,200)
  surface.push(answer(5,'later'))
  assert.equal((await readReference(catalog,earlier.items[0])).text,long)
  assert.equal((await readReference(catalog,latest.items[0])).text,'new')
  await assert.rejects(listReplies(catalog,'A','Alpha',-1),/offset/)
})

test('long replies expose a locator and exact omission count; only the actual recipient can page the pinned version',async()=>{
  const {catalog,state,surface,long,revoked}=fixture()
  const citations=(await listReplies(catalog,'A','Alpha')).items
  const task:Task={id:'sent',sessionId:'B',chatId:'new',kind:'dispatch',workspaceId:'Beta',status:'accepted',createdAt:4,title:'read',citations}
  state.tasks.push(task)
  const input={taskId:task.id,index:1,offset:0}
  const parts=await new Tasks(catalog).contents({id:'sent',chatId:'new',text:'read',mode:'queue',citations},task,'read',[])
  const content=JSON.stringify(parts)
  assert.match(content,/start.*kun_read_reference.*end/)
  assert.ok(!content.includes('MIDDLE'))
  assert.match(content,new RegExp('省略 '+(long.length-2000)))
  assert.ok(!referencePreview('dsh-session:ABC','sent',1,40).includes('dsh-session:'))
  await assert.rejects(readPage(catalog,'B',input),/已收到/)
  task.messageSeq=7
  await assert.rejects(readPage(catalog,'C',input),/接收者/)
  let text=''
  while (true) {
    const page=await readPage(catalog,'B',input)
    text+=page.text
    if (page.nextOffset===null) break
    input.offset=page.nextOffset
  }
  assert.equal(text,long)
  revoked.add('B')
  await assert.rejects(readPage(catalog,'B',input),/不可访问/)
  revoked.clear()
  revoked.add('A')
  await assert.rejects(readPage(catalog,'B',input),/不可访问/)
  revoked.clear()
  surface[0]=answer(1,'replacement')
  await assert.rejects(readPage(catalog,'B',input),/版本/)
})

test('the summary button selects the latest nonempty chat without interpreting prose',async()=>{
  const {catalog,directory,state,reads}=fixture()
  assert.equal(previousChat(state.chats,state.tasks)?.id,'old')
  assert.equal(reads.length,0)
  assert.equal((await summaryReferences(catalog,directory))[0].id,'old')
  assert.deepEqual(reads,['old'])
  await assert.rejects(summaryReferences(catalog,directory,{count:0}),/历史范围/)
})

test('history grants restrict projects and workflows, suppress nested data, and recheck version and permissions',async()=>{
  const {catalog,directory,history}=fixture()
  for (const range of [{count:3,workspaceId:'Alpha'},{workspaceId:'Alpha'}]) {
    const [cite]=await summaryReferences(catalog,directory,range)
    const reply=await readReference(catalog,cite)
    assert.match(reply.text,/repair/)
    assert.doesNotMatch(reply.text,/secret|nested|hidden|private/)
  }
  const pinned=await freezeHistory(catalog,'old')
  const reply=await readReference(catalog,pinned)
  assert.match(reply.text,/secret/)
  history.push(answer(11,'new addition'))
  await assert.rejects(readReference(catalog,pinned),/已改变/)
  directory.workspaces.pop()
  await assert.rejects(readReference(catalog,pinned),/失权/)
})

test('reader registration is local to an ordinary recipient, requires a consumed message and guards execution identity',async()=>{
  const {installAgent}=await import('../src/host/agent.js')
  const {catalog,state,long}=fixture()
  const citations=(await listReplies(catalog,'A','Alpha')).items
  const task:Task={id:'sent',sessionId:'B',chatId:'new',kind:'dispatch',workspaceId:'Beta',status:'accepted',createdAt:4,title:'read',citations}
  const hooks=new Map<string,(...args:unknown[])=>Promise<unknown>>()
  type Tool={name:string;execute:(input:unknown,execution:unknown)=>Promise<{text:string}>}
  const make=(id:string)=>{
    const tools=new Map<string,Tool>()
    return {id,tools,ctx:{inject:(_:string[],fn:(scope:unknown)=>void)=>fn({tools:{register:(tool:Tool)=>tools.set(tool.name,tool)}})}}
  }
  const b=make('B'),c=make('C')
  Object.assign(catalog,{excluded:new Set(['new'])})
  Object.assign(catalog.ctx,{agents:{list:()=>[b,c],get:(id:string)=>id==='B'?b:c},effect(){},on:(key:string,fn:(...args:unknown[])=>Promise<unknown>)=>hooks.set(key,fn)})
  const prepare=await installAgent(catalog,{} as Parameters<typeof installAgent>[1])
  assert.equal(b.tools.size,0)
  state.tasks.push(task)
  await prepare('B' as Parameters<typeof prepare>[0])
  assert.deepEqual([...b.tools.keys()],['kun_read_reference'])
  const signal=new AbortController().signal
  const enter=hooks.get('agent/pre-step')!
  const messages=[{source:{kind:'user',rpcId:'sent'}}]
  await enter({agent:b,signal,messages,step:1},async()=>({kind:'enter',messages}))
  assert.equal(c.tools.size,0)
  assert.deepEqual([...b.tools.keys()],['kun_read_reference'])
  const reader=b.tools.get('kun_read_reference')!
  const input={taskId:'sent',index:1,offset:8000}
  await assert.rejects(reader.execute(input,{agent:b,signal}),/已收到/)
  task.messageSeq=2
  await assert.rejects(reader.execute(input,{agent:c,signal}),/原接收/)
  assert.equal((await reader.execute(input,{agent:b,signal})).text,long.slice(8000,16000))
})

test('a historical summary keeps execution receipts distinct from the requested conditions',async()=>{
  const {catalog}=fixture()
  const tasks=new Tasks(catalog)
  const text='帮我总结上一次的对话'
  const job:Task={id:'summary',sessionId:'new',chatId:'new',kind:'chat',status:'accepted',createdAt:5,title:text}
  const citation=await freezeHistory(catalog,'old')
  const request={id:job.id,chatId:'new',text,mode:'queue' as const,citations:[citation]}
  const direct=await tasks.contents(request,job,text,[])
  const prompted=await tasks.contents({...request,summary:true},job,text,[])
  assert.equal(prompted.length,direct.length+1)
  assert.deepEqual([prompted[0],...prompted.slice(2)],direct)
  const guidance=prompted[1]
  assert.ok(guidance.type==='text')
  assert.match(guidance.text,/用户原话.*规则.*提案.*实际经过/u)
  assert.match(guidance.text,/尝试次数.*不能据此新增条件/u)
  assert.match(guidance.text,/完整定位.*回执 R1.*当前.*taskId/u)
  assert.doesNotMatch(guidance.text,/board\.html|第二次|T1/u)
  assert.ok(JSON.stringify(direct).includes('[Kun old #5] assistant: repair'))
})

test('summary does not read history when bound to a recipient or mixed with other material',async()=>{
  const {catalog,reads}=fixture()
  const tasks=new Tasks(catalog)
  const request={id:'ffffffff-ffff-ffff-ffff-ffffffffffff',chatId:'new',text:'帮我总结上一次的对话',summary:true,mode:'queue' as const}
  await assert.rejects(tasks.send({...request,target:{sessionId:'B',workspaceId:'Beta'}}))
  await assert.rejects(tasks.send({...request,files:['attachment']}),/单独/)
  await assert.rejects(tasks.send({...request,chatId:'old'}),/已改变/)
  assert.equal(reads.length,0)
})

test('a revoked nested history is rejected without opening its body, independent project grants stay usable',async()=>{
  const {catalog,state,directory,reads}=fixture()
  state.chats.unshift({id:'prior',title:'prior',archivedAt:1,createdAt:0})
  state.tasks.push({...state.tasks[0],id:'prior-task',chatId:'prior',sessionId:'prior',workspaceId:'Gamma'})
  state.tasks[1].citations=[{kind:'history',id:'prior',label:'prior'}]
  await assert.rejects(freezeHistory(catalog,'old'),/失权/)
  assert.equal(reads.length,0)
  const [cite]=await summaryReferences(catalog,directory,{count:3,workspaceId:'Alpha'})
  assert.match((await readReference(catalog,cite)).text,/repair/)
  assert.equal(reads.includes('prior'),false)
})

test('only selected archive lines are granted, in transcript order, and missing or duplicated sequence numbers fail',async()=>{
  const {catalog,history}=fixture()
  const cite=await freezeHistory(catalog,'old',{seqs:[7,5]})
  const pinned=await readReference(catalog,cite)
  assert.equal(pinned.text,'[Kun old #5] assistant: repair\n[Kun old #7] user: other')
  for(const seqs of [[],[1],[4,4],[7,12]]) await assert.rejects(freezeHistory(catalog,'old',{seqs}),/历史消息/)
  history.push(answer(10,'unselected'))
  assert.equal((await readReference(catalog,cite)).text,pinned.text)
  history[2]=answer(5,'changed')
  await assert.rejects(readReference(catalog,cite),/已改变/)
})

test('Markdown file links check the originating workspace and locked citation before opening a regular local file',async t=>{
  const {mkdtemp,writeFile,symlink,rm,realpath}=await import('node:fs/promises')
  const {join}=await import('node:path')
  const {tmpdir}=await import('node:os')
  const {referenceFile}=await import('../src/host/references.js')
  const {catalog,revoked,surface}=fixture()
  const root=await realpath(await mkdtemp(join(tmpdir(),'kun-markdown-')))
  t.after(()=>rm(root,{recursive:true,force:true}))
  Object.assign(catalog,{owner:()=>({path:root,id:'Alpha'})})
  const original=join(root,'requirements.md')
  await writeFile(original,'original')
  await symlink(original,join(root,'alias.md'))
  const [cite]=(await listReplies(catalog,'A','Alpha')).items
  const open=(path:string)=>referenceFile(catalog,'A','Alpha',path,cite)
  assert.equal(await open('./requirements.md'),original)
  await assert.rejects(open('../other.md'),/越出/)
  await assert.rejects(open('alias.md'),/越出/)
  await assert.rejects(referenceFile(catalog,'A','Beta',original,cite),/来源不匹配/)
  revoked.add('A')
  await assert.rejects(open(original),/不可访问/)
  revoked.clear()
  surface[1]=answer(2,'modified')
  await assert.rejects(open(original),/版本/)
})


test('lock latest archive before permission checks, exclude removed-before-start, ignore unrelated project names in generic consent',async()=>{
  const {catalog,state,reads,directory}=fixture()
  state.chats.push({id:'recent',createdAt:3,archivedAt:4,title:'recent'})
  const task:Task={...state.tasks[1],id:'newer',chatId:'recent',sessionId:'recent',workspaceId:'Gamma'}
  state.tasks.push(task)
  directory.workspaces.push({name:'对话',id:'other',path:'other'})
  assert.equal(previousChat(state.chats,state.tasks)?.id,'recent')
  for(const range of [{count:1},{count:3}]) await assert.rejects(summaryReferences(catalog,directory,range),/失权/)
  assert.equal(reads.length,0)
  task.status='cancelled'
  task.evidence={reason:'removed-before-start',files:[],exits:[]}
  assert.equal(previousChat(state.chats,state.tasks)?.id,'old')
  assert.equal((await summaryReferences(catalog,directory))[0].id,'old')
  assert.deepEqual(reads,['old'])
})

test('an inaccessible project never falls back to a similarly named archive',async()=>{
  const {catalog,directory,reads}=fixture()
  await assert.rejects(summaryReferences(catalog,directory,{workspaceId:'Beta2'}),/项目/)
  assert.equal(reads.length,0)
})

test('archive search isolates inaccessible results for both title and body without reading them',async()=>{
  const {searchHistory}=await import('../src/host/references.js')
  const {catalog,state,directory,reads}=fixture()
  // This fixture serves the same transcript for every authorized ID.
  state.chats=state.chats.filter(c=>c.id!=='empty')
  state.chats.push({id:'lost',title:'repair',createdAt:0,archivedAt:1})
  state.tasks.push({...state.tasks[0],id:'outside',sessionId:'lost',workspaceId:'other'})
  const signal=new AbortController()
  const hits=await searchHistory(catalog,'REPaiR',signal.signal)
  assert.deepEqual(hits,{matches:['old'],incomplete:true})
  assert.ok(!reads.includes('lost'))
  assert.deepEqual(await searchHistory(catalog,'original',signal.signal),{matches:['old'],incomplete:true})
  let catalogs=0
  catalog.list=async()=>{if (++catalogs>1) directory.workspaces.splice(0);return directory}
  const revoked=await searchHistory(catalog,'original',signal.signal)
  assert.ok(!revoked.matches.includes('old') && revoked.incomplete)
  signal.abort()
  await assert.rejects(searchHistory(catalog,'original',signal.signal),{name:'AbortError'})
})

test('only an admitted summary separates read-only context and preserves the native authored ID',async()=>{
  const {summaryMessages}=await import('../src/host/agent.js')
  const {state}=fixture()
  const task:Task={...state.tasks[0],historySummary:true,userLength:2}
  const message={id:'m1',role:'user',source:{kind:'user',rpcId:task.id},content:[
    {type:'text',text:'好的'},{type:'text',text:'summary directions'},{type:'text',text:'archive'},
  ]} as unknown as Parameters<typeof summaryMessages>[0]
  const [extra,direct]=summaryMessages(message,task)
  assert.equal(extra.source.kind,'kun-context')
  assert.deepEqual(extra.content,message.content.slice(1))
  assert.equal(direct.id,message.id)
  assert.deepEqual(direct.content,[message.content[0]])
  assert.deepEqual(summaryMessages(message,{...task,id:'another'}),[message])
  assert.deepEqual(summaryMessages(message,{...task,historySummary:undefined}),[message])
  assert.deepEqual(summaryMessages(message,{...task,kind:'dispatch'}),[message])
})


test('the same history access check hides stale titles and nested labels without discarding chat identity or authorized project excerpts',async()=>{
  const {state,catalog,directory,reads}=fixture()
  state.chats[0].title='private Alpha title'
  const mixed=await freezeHistory(catalog,'old')
  const excerpt=await freezeHistory(catalog,'old',{workspaceId:'Beta'})
  assert.equal(excerpt.label,'指定项目的对话')
  const receiver:Task={...state.tasks[1],sessionId:'empty',chatId:'empty',id:'indirect',citations:[mixed,{...excerpt,label:mixed.label}]}
  state.tasks.push(receiver)
  const count=reads.length
  const removed = directory.workspaces.shift()!
  const access=workflowAccess(state,directory)
  assert.equal(access.projectChat(state.chats[0]).id,'old')
  assert.ok(access.projectChat(state.chats[1]).unavailable)
  assert.doesNotMatch(JSON.stringify(state.chats.map(access.projectChat)),/private Alpha/)
  assert.deepEqual(access.presentTask(receiver).citations,[excerpt])
  assert.equal(reads.length,count)
  assert.match((await readReference(catalog,excerpt)).text,/other/)
  await assert.rejects(readReference(catalog,mixed),/失权/)
  directory.workspaces.unshift(removed)
  assert.equal(workflowAccess(state,directory).projectChat(state.chats[0]).title,'private Alpha title')
})

function withReceipt(){
  const {state,directory,catalog}=fixture()
  for (const task of state.tasks) task.workspaceId=undefined
  directory.sessions.push({id:'qa',workspaceId:'Alpha',title:'QA',updatedAt:1,running:false,live:false,blank:false})
  state.tasks.push({id:'job',kind:'workflow',workflowId:'flow',chatId:'old',sessionId:'qa',workspaceId:'Alpha',nodeId:'n',
    title:'verify board',status:'completed',createdAt:50,acceptedSeq:9,cleared:true})
  state.flows.workflows.push({id:'flow',name:'Board',workspaceId:null,nodes:[{
    id:'n',title:'test',target:{kind:'existing',sessionId:'qa'},workspaceId:'Alpha',x:0,y:0,prompt:'verify',delivery:true,
  }],edges:[]})
  state.flows.runs.push({workflowId:'flow',status:'running',confirmations:[],attempts:[
    {id:'job',nodeId:'n',number:1,startedAt:'today',sessionId:'qa',status:'passed'},
  ]})
  return {state,directory,catalog}
}

test('a neutral chat can supply the requested project workflow receipts without its unrelated transcript or other project records',async()=>{
  const {state,directory,catalog}=withReceipt()
  const [pinned]=await summaryReferences(catalog,directory,{count:3,workspaceId:'Alpha',workflow:true})
  const snapshot=await readReference(catalog,pinned)
  assert.equal(pinned.id,'old')
  assert.match(snapshot.text,/job.*verify board.*passed/)
  assert.doesNotMatch(snapshot.text,/secret|repair|other|nested/)
  assert.match(snapshot.text,/^\[Kun old 工作流回执 R1\] /)
  if (!('receipts' in snapshot)) assert.fail('missing receipt index')
  const [{label,...original}]=snapshot.receipts
  assert.equal(label,'R1')
  assert.equal(original.taskId,'job')
  // Old transcripts were pinned before labels were part of the rendered material.
  const version=createHash('sha256').update(JSON.stringify(['old',pinned.scope?.workspaceId,pinned.scope?.workflow,snapshot.lines,[original]])).digest('hex')
  const legacy={...pinned,version}
  assert.notEqual(pinned.version,legacy.version)
  const prior=await readReference(catalog,legacy)
  assert.equal(prior.text,'[Kun old 工作流回执] '+JSON.stringify(original))
  assert.ok('receipts' in prior)
  assert.deepEqual(prior.receipts,[original])
  const job=state.tasks.find(t=>t.id==='job')!
  state.tasks.push({...job,id:'retry'})
  state.flows.runs.at(-1)!.attempts.push({id:'retry',nodeId:'n',number:2,startedAt:'later',sessionId:'qa',status:'failed'})
  for (const old of [legacy,pinned]) await assert.rejects(readReference(catalog,old),/改变/)
  const fresh=await freezeHistory(catalog,'old',pinned.scope)
  const retry=await readReference(catalog,fresh)
  assert.ok('receipts' in retry)
  assert.deepEqual(retry.receipts.map(r=>[r.label,r.taskId,r.attempt,r.status]),[['R1','job',1,'passed'],['R2','retry',2,'failed']])
  assert.match(retry.text,/\[Kun old 工作流回执 R2\].*"taskId":"retry"/)
  state.tasks.pop()
  state.flows.runs.at(-1)!.attempts.pop()
  assert.equal((await readReference(catalog,legacy)).text,prior.text)
  await assert.rejects(readReference(catalog,fresh),/改变/)
  directory.sessions.splice(0)
  for (const old of [legacy,pinned]) await assert.rejects(readReference(catalog,old),/没有可引用|改变|失权/)
})

test('withdraw a cleared workflow receipt without concealing unrelated messages or a different project',async()=>{
  const {catalog,directory,state}=withReceipt()
  state.tasks.find(t=>t.id==='two')!.workspaceId='Beta'
  const all=await freezeHistory(catalog,'old')
  const project=await freezeHistory(catalog,'old',{workspaceId:'Alpha',workflow:true})
  const single=await freezeHistory(catalog,'old',{seqs:[5]})
  const other=await freezeHistory(catalog,'old',{workspaceId:'Beta'})
  const task:Task={id:'sent',sessionId:'new',chatId:'new',kind:'chat',messageSeq:4,acceptedSeq:4,status:'accepted',createdAt:51,
    title:'read',citations:[single,all,project,other]}
  state.tasks.push(task)
  const original=directory.sessions.pop()!
  const access=workflowAccess(state,directory)
  const chat=access.projectChat(state.chats[0])
  assert.equal(chat.receiptsUnavailable,true)
  assert.equal(chat.unavailable,undefined)
  assert.deepEqual(access.presentTask(task).citations?.map(c=>c.version),[single.version,other.version])
  assert.ok(access.historyIssue('new'))
  assert.match((await readReference(catalog,single)).text,/repair/)
  assert.match((await readReference(catalog,other)).text,/other/)
  await assert.rejects(readReference(catalog,all),/回执.*失权/)
  await assert.rejects(freezeHistory(catalog,'old'),/回执.*失权/)
  directory.sessions.push(original)
  assert.equal(workflowAccess(state,directory).projectChat(state.chats[0]).receiptsUnavailable,undefined)
  assert.match((await readReference(catalog,project)).text,/R1/)
})

test('a receipt lost or changed during the last directory lookup cannot be paged or sent',async()=>{
  for (const release of ['page','prompt']) for (const change of ['revoke','status','remove']){
    const {catalog,directory,state}=withReceipt()
    const cite=await freezeHistory(catalog,'old',{workspaceId:'Alpha'})
    const task:Task={id:'sent',sessionId:'new',chatId:'new',kind:'chat',messageSeq:4,acceptedSeq:4,status:'accepted',createdAt:51,
      title:'read',citations:[cite]}
    state.tasks.push(task)
    let calls=0
    let committed=false
    catalog.list=async()=>{
      if (++calls===4) {
        if (change==='revoke') directory.sessions.splice(0)
        if (change==='status') state.flows.runs[0].attempts[0].status='failed'
        if (change==='remove') state.flows.runs[0].attempts.splice(0)
      }
      return directory
    }
    const result=release==='page' ? readPage(catalog,'new',{taskId:'sent',index:0}) :
      new Tasks(catalog).admit(task,[],[],undefined,()=>{committed=true;return false})
    await assert.rejects(result,/失权|改变|变化/,release+' '+change)
    assert.equal(calls,4)
    assert.equal(committed,false)
  }
})

test('the final recipient status check cannot release a stale source, role, chat context or receipt',async()=>{
  for (const change of ['normal','archive-source','role-recipient','active-chat','project-context','citation','consumed']) {
    const {catalog,state,revoked,long}=fixture()
    const chat=['active-chat','project-context'].includes(change)
    const sessionId=chat?'new':'B'
    const citations=(await listReplies(catalog,'A','Alpha')).items
    const task:Task={id:'sent',sessionId,chatId:'new',kind:chat?'chat':'dispatch',workspaceId:'Beta',
      messageSeq:4,status:'accepted',createdAt:4,title:'read',citations}
    state.tasks.push(task)
    let checks=0
    const status=async()=>{
      if (++checks===2) {
        if (change==='archive-source') revoked.add('A')
        if (change==='role-recipient') revoked.add('B')
        if (change==='active-chat') state.active='other'
        if (change==='project-context') state.tasks.push({...task,id:'later',messageSeq:5,workspaceId:'Alpha'})
        if (change==='citation') task.citations=[citations[0]]
        if (change==='consumed') delete task.messageSeq
      }
      return true
    }
    catalog.accessible=status
    catalog.assertTarget=async target=>{if(target.sessionId===sessionId) await status()}
    const result=readPage(catalog,sessionId,{taskId:'sent',index:1,offset:4000})
    if (change==='normal'||change==='project-context') assert.equal((await result).text,long.slice(4000,12000))
    else await assert.rejects(result,/不可访问|已变更/,change)
    assert.equal(checks,2)
  }
})

test('recheck the archived source graph and receiver after the last asynchronous permission lookup',async()=>{
  for (const change of ['normal','source','recipient','active']) {
    const {catalog,directory,state,revoked}=fixture()
    const cite=await freezeHistory(catalog,'old',{workspaceId:'Alpha'})
    const chat=change==='active'
    const sessionId=chat?'new':'B'
    state.tasks.push({id:'sent',sessionId,chatId:'new',kind:chat?'chat':'dispatch',workspaceId:'Beta',
      messageSeq:4,status:'accepted',createdAt:4,title:'read',citations:[cite]})
    let checks=0
    catalog.accessible=async()=>{checks++;return true}
    catalog.assertTarget=async()=>{checks++}
    catalog.list=async()=>{
      if (checks===2) {
        if (change==='source') directory.workspaces.shift()
        if (change==='recipient') revoked.add('B')
        if (change==='active') state.active='later'
      }
      return directory
    }
    const result=readPage(catalog,sessionId,{taskId:'sent',index:0})
    if (change==='normal') assert.match((await result).text,/repair/)
    else await assert.rejects(result,/不可访问|已变更|失权/,change)
  }
})

test('late role loss suppresses both the reply picker and a locked preview',async()=>{
  for(const picker of [true,false]) {
    const {catalog,revoked}=fixture()
    const [cite]=(await listReplies(catalog,'A','Alpha')).items
    let checks=0
    catalog.assertTarget=async()=>{if(++checks===2) revoked.add('A')}
    await assert.rejects(picker?listReplies(catalog,'A','Alpha'):readReference(catalog,cite),/不可访问/)
  }
})

test('summary guidance attributes a secondhand reply to its quoting message without changing the body or direct prompt',async()=>{
  const {summaryMessages}=await import('../src/host/agent.js')
  const {catalog,state,reads,history}=fixture()
  history[2]=answer(5,'Earlier answer refers to a different session reply #7.')
  const pin=await freezeHistory(catalog,'old')
  const tasks=new Tasks(catalog)
  const text='回顾上次的对话'
  const task:Task={...state.tasks[0],sessionId:'new',userLength:text.length,historySummary:true}
  const request={id:task.id,chatId:'new',text,mode:'queue' as const,citations:[pin]}
  const explicit=await tasks.contents(request,task,text,[])
  const content=await tasks.contents({...request,summary:true},task,text,[])
  assert.equal(explicit.length,2)
  assert.deepEqual(content.slice(2),explicit.slice(1))
  const message={id:'msg',role:'user',source:{kind:'user',rpcId:task.id},content} as unknown as Parameters<typeof summaryMessages>[0]
  const [extra,direct]=summaryMessages(message,task)
  assert.deepEqual(direct.content,[{type:'text',text}])
  const [guide,body]=extra.content
  assert.ok(guide.type==='text' && body.type==='text')
  assert.match(guide.text,/行首.*角色.*完整定位.*taskId/)
  assert.match(guide.text,/正文.*转述.*引用转述所在.*不沿用或推测/)
  assert.doesNotMatch(guide.text,/capturedThroughSeq|#\d/)
  assert.match(body.text,/\[Kun old #5\] assistant: Earlier answer refers to a different session reply #7\.\n\[Kun old #7\] user: other/)
  assert.deepEqual(reads,['old','old','old'])
})

test('project recall joins a neutral request to its one visible recipient, excluding mixed turns',async()=>{
  const {catalog,directory,state}=fixture()
  const direct=(project:string):Task=>({id:'to-'+project,sessionId:'to-'+project,workspaceId:project,
    title:'核算 '+project,kind:'dispatch',chatId:'old',originId:'one',createdAt:1,status:'completed',acceptedSeq:1})
  for (const p of directory.workspaces) directory.sessions.push({id:'to-'+p.id,workspaceId:p.id,title:'核算',
    updatedAt:1,running:false,live:false,blank:false})
  delete state.tasks[0].workspaceId
  state.tasks.push(direct('Alpha'))
  const snapshot=async()=>readReference(catalog,(await summaryReferences(catalog,directory,{workspaceId:'Alpha'}))[0])
  const related=await snapshot()
  assert.match(related.text,/工作流修复/)
  assert.match(related.text,/核算 Alpha/)
  assert.doesNotMatch(related.text,/secret|nested|核算 Beta/)
  state.tasks.push(direct('Beta'))
  const mixed=await snapshot()
  assert.match(mixed.text,/核算 Alpha/)
  assert.doesNotMatch(mixed.text,/工作流修复|repair|secret|核算 Beta/)
  directory.sessions=directory.sessions.filter(s=>s.workspaceId!=='Alpha')
  await assert.rejects(snapshot(),/失权|不可访问/)
})
