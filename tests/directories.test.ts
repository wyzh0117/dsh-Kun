import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { deliveryLinks } from '../src/client/deliveries.js'
import { checkedFiles, locationAt } from '../src/host/artifacts.js'
import type { Catalog } from '../src/host/directory.js'
import { fileRoot, writesInFlight, writeTargets } from '../src/host/files.js'
import { Materials, pinMaterials } from '../src/host/materials.js'
import { filesIn } from '../src/host/history.js'
import { referenceFile } from '../src/host/references.js'
import { plan, Workflows, settlement } from '../src/host/workflows.js'
import { control } from '../src/host/coordination.js'
import type { Tasks } from '../src/host/tasks.js'
import {modelContext} from './model-fixture.js'
import type { KunState } from '../src/shared/protocol.js'
import { emptyWorkflow } from '../src/workflow/model.js'
import type { Directory, MaterialRecord, Snapshot, Task } from '../src/shared/protocol.js'
import { newWorkflowNode, validateMaterials } from '../src/workflow/model.js'

const sha=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex')
const path='same.txt', workspaceId='local'
const source={kind:'path' as const,workspaceId,path}
function setup(t:TestContext) {
  const base=realpathSync(mkdtempSync(join(tmpdir(),'kun-roots-')))
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  const [A,B,C]=['alpha','beta','other'].map(name=>join(base,name))
  for (const dir of [A,B,C]) mkdirSync(dir)
  writeFileSync(join(A,path),'one')
  writeFileSync(join(B,path),'two')
  const project={id:workspaceId,name:'local',path:A,paths:[A,B]}
  const directory:Directory={workspaces:[project],sessions:[]}
  const task=(id:string,cwd=B):Task=>({id,chatId:'kun',kind:'workflow',sessionId:id,title:id,workspaceId,cwd,
    ticketId:'ticket',createdAt:1,status:'running'})
  return {A,B,C,project,directory,task}
}

test('D01–D03 resolve only a unique source or explicit cwd, then pin the authorized root across reorder',t=>{
  const {A,B,C,project,directory}=setup(t)
  assert.throws(()=>pinMaterials([source],directory),/root/)
  assert.deepEqual(pinMaterials([source],directory,workspaceId,B),[{...source,root:B}])
  assert.deepEqual(pinMaterials([{...source,path:join(A,path)}],directory),[{...source,path:join(A,path),root:A}])
  assert.throws(()=>pinMaterials([{...source,path:join(C,path)}],directory),/来源目录/)
  assert.throws(()=>validateMaterials([{...source,root:A,followPrimary:true}]),/同时指定/)
  assert.throws(()=>validateMaterials([{...source,roooot:A} as typeof source]),/路径材料/)
  writeFileSync(join(B,'only.txt'),'only')
  const pinned=pinMaterials([{...source,path:'only.txt'}],directory)
  assert.deepEqual(pinned,[{...source,path:'only.txt',root:B}])
  project.paths=[B,A]
  project.path=B
  writeFileSync(join(A,'only.txt'),'other')
  assert.deepEqual(pinMaterials(pinned,directory),pinned)
  assert.equal(fileRoot(project,path,A),A)
  assert.equal(fileRoot(project,join(B,path),A),B)
  project.paths=[B]
  assert.throws(()=>fileRoot(project,path,A),/目录/)
})

test('D02 a real zero exit from A cannot attest to B, even with identical names and a later move',t=>{
  const {A,B,task,project}=setup(t)
  const events=[{type:'workspace-root/change',seq:4,data:{cwd:B}},{type:'workspace-root/change',seq:12,data:{cwd:A}}] as SessionEvent[]
  assert.equal(locationAt(A,events,3).root,A)
  assert.equal(locationAt(A,events,6).root,B)
  assert.equal(locationAt(A,events,18).root,A)
  const worker=task('worker')
  worker.status='completed'
  worker.acceptedSeq=1
  worker.evidence={reason:'completed',replySeq:10,endSeq:11,files:[{kind:'files',root:B,path,seq:9,digest:sha('two')}],
    exits:[{seq:6,callId:'check',command:'check',code:0,cwd:A,testFiles:[{path,digest:sha('one')}]}]}
  const node={...newWorkflowNode('test',0,0,workspaceId),cwd:B,expect:'test' as const,testCommand:'check',testFiles:[path]}
  assert.equal(settlement(node,worker).status,'finished')
  worker.evidence.exits.push({seq:8,callId:'checkB',command:'check',code:0,cwd:B,testFiles:[{path,digest:sha('two')}]})
  assert.equal(settlement(node,worker).status,'passed')
  const event={seq:9,time:Date.now()+1} as SessionEvent
  assert.deepEqual(checkedFiles(A,worker.evidence.files,[event]).filesChecked,[])
  assert.deepEqual(checkedFiles(B,worker.evidence.files,[event]).filesChecked,[path])
  assert.deepEqual(checkedFiles(A,worker.evidence.files,[event],false,project).filesChecked,[join(B,path)])
  const edits=worker.evidence.files
  edits.push({kind:'changes',seq:9,root:A,path})
  assert.equal(settlement(node,worker).status,'passed')
  edits.push({kind:'changes',seq:9,root:B,path})
  assert.equal(settlement(node,worker).status,'finished')
  const state={workspaces:[project],tasks:[worker],flows:{runs:[]}} as unknown as Snapshot
  const lookup=deliveryLinks(state,'kun',undefined,undefined,worker,10)
  assert.equal(lookup(join(B,path))?.[0]?.file.digest,sha('two'))
  assert.equal(lookup(join(A,path)),undefined)
  assert.deepEqual(lookup('/kun-delivery/worker/9?path='+encodeURIComponent(join(A,path))),[])
})

test('D03–D04 first-read cache isolates roots, follows only on request and rechecks grants and links',async t=>{
  const {A,B,C,task,project}=setup(t)
  const state:{materialVersions?:Record<string,MaterialRecord>}={}
  const saved=new Map<string,Buffer>()
  const streams=async (data:AsyncIterable<Buffer>)=>{
    const chunks:Buffer[]=[]
    for await (const chunk of data) chunks.push(chunk)
    return Buffer.concat(chunks)
  }
  const catalog={
    signal:new AbortController().signal,db:{read:()=>structuredClone(state),change:(edit:(s:typeof state)=>void)=>edit(state)},
    owner:()=>project,currentWorkspace:()=>project,accessible:async()=>true,assertTarget:async()=>{},
    ctx:{attachments:{
      async saveFileStream({name,data}:{name:string;data:AsyncIterable<Buffer>}) {
        const bytes=await streams(data), attachmentId='sha256:'+sha(bytes)
        saved.set(attachmentId,bytes)
        return {name,bytes:bytes.length,attachmentId}
      },
      async *readFileStream({attachmentId}:{attachmentId:string}) { yield saved.get(attachmentId)! },
    },fileUploads:{async uploadStream({data}:{data:AsyncIterable<Buffer>}) {return {receiptId:sha(await streams(data))}}}},
  } as unknown as Catalog
  const fromA={...source,root:A}
  const sources=[fromA,{...source,root:B},{...source,root:A,kind:'latest' as const},{...source,kind:'latest' as const,followPrimary:true}]
  const before=task('before'),after=task('after')
  await new Materials(catalog).attach(before,sources,()=>true)
  assert.deepEqual(before.materialRecords?.map(r=>r.digest),['one','two','one','one'].map(sha))
  writeFileSync(join(A,path),'new')
  writeFileSync(join(B,path),'alt')
  project.path=B
  project.paths=[B,A]
  const materials=new Materials(catalog)
  await materials.attach(after,sources,()=>true)
  assert.deepEqual(after.materialRecords?.map(r=>r.digest),['one','two','new','alt'].map(sha))
  assert.deepEqual(after.materialRecords?.map(r=>r.root),[A,B,A,B])
  assert.equal(after.materialRecords?.[0].at,before.materialRecords?.[0].at)
  project.paths=[B]
  await assert.rejects(materials.attach(task('denied'),[fromA],()=>true),/目录/)
  await assert.rejects(materials.verify(after),/目录/)
  await materials.attach(task('allowed'),[{...source,root:B}],()=>true)
  project.paths=[B,A]
  renameSync(join(A,path),join(A,'old'))
  symlinkSync(join(C,path),join(A,path))
  await assert.rejects(materials.attach(task('linked'),[fromA],()=>true),/链接/)
})

test('D05 conflict check covers nested aliases and outstanding receipts across projects without locking sibling names',t=>{
  const {A,B,C,task,project}=setup(t)
  const nested=join(A,'nested')
  mkdirSync(nested)
  const active=task('first',A)
  active.writeFiles=writeTargets(project,A,[path,'nested/new.txt'])
  assert.equal(writesInFlight([active],writeTargets(project,B,[path])),false)
  const alias=writeTargets({path:nested,paths:[nested]},nested,['./new.txt'])
  assert.equal(writesInFlight([active],alias),true)
  active.status='unknown'
  assert.equal(writesInFlight([active],alias),true)
  active.status='failed'
  assert.equal(writesInFlight([active],alias),false)
  assert.throws(()=>writeTargets(project,A,['../beta/same.txt']),/相对/)
  symlinkSync(C,join(A,'other'))
  assert.throws(()=>writeTargets(project,A,['other/future/result']),/链接/)
  linkSync(join(A,path),join(C,'second'))
  assert.throws(()=>writeTargets(project,A,[path]),/链接/)
})

test('D02 native and PTC patch metadata identifies distinct applied paths, including partial results',()=>{
  const diffs=['/B/north/id.txt','/B/north/id.txt','/B/south/id.txt'].map(path=>({path,oldText:'old',newText:'new'}))
  const meta={diffs,stopped:true}
  const tools=new Map([['call','apply_patch']])
  const native={seq:4,type:'tool/result',surfaceOp:'append',data:{meta,message:{toolCallId:'call'}}} as unknown as SessionEvent
  const ptc={seq:4,type:'tool/ptc-dispatch',data:{meta,name:'apply_patch'}} as unknown as SessionEvent
  for (const event of [native,ptc]) assert.deepEqual(filesIn(event,tools).map(f=>f.path),[diffs[0].path,diffs[2].path])
  const failed={seq:5,type:'tool/ptc-dispatch',data:{meta,name:'apply_patch',isError:true}} as unknown as SessionEvent
  assert.deepEqual(filesIn(failed,tools),[])
})

test('D02 changes require an applied mutation at the declared target in the actual working directory',t=>{
  const {A,B,task}=setup(t)
  const worker=task('worker')
  Object.assign(worker,{status:'completed',acceptedSeq:1})
  const node={...newWorkflowNode('update',0,0,workspaceId),cwd:B,expect:'changes' as const,writeFiles:[path]}
  const status=(name:string,meta:unknown)=>{
    const event={type:'tool/ptc-dispatch',seq:3,data:{name,meta}} as unknown as SessionEvent
    worker.evidence={reason:'completed',replySeq:4,endSeq:5,files:filesIn(event,new Map()),exits:[]}
    return settlement(node,worker).status
  }
  const edit=(root:string,file=path)=>({path:join(root,file),oldText:'one',newText:'two'})
  const one=edit(A),two=edit(B),sibling=edit(B,'other.txt')
  assert.equal(status('edit',{path:one.path,diffs:[one]}),'finished')
  assert.equal(status('write',{operation:'create',path:one.path,diffs:[]}),'finished')
  assert.equal(status('write',{operation:'create',path:two.path,diffs:[]}),'passed')
  assert.equal(status('write',{operation:'update',path:two.path,diffs:[]}),'finished')
  assert.equal(status('edit',{path:two.path,diffs:[]}),'finished')
  assert.equal(status('edit',{path:two.path,diffs:[two]}),'passed')
  assert.equal(status('apply_patch',{diffs:[sibling]}),'finished')
  assert.equal(status('apply_patch',{diffs:[two],stopped:true}),'finished')
  assert.equal(status('apply_patch',{diffs:[two]}),'passed')
  assert.equal(status('apply_patch',{diffs:[{...two,newText:two.oldText}]}),'finished')
})

test('D02 historical result links require the original reply receipt after a native working-directory change',async t=>{
  const {A,B,task,project,directory}=setup(t)
  const worker=task('worker')
  worker.status='completed'
  worker.turn=2
  worker.evidence={replySeq:8,replyTurn:2,files:[],exits:[]}
  worker.priorResults=[{turn:1,evidence:{replySeq:3,replyTurn:1,files:[],exits:[]}}]
  worker.id='record'
  directory.sessions.push({workspaceId,id:'worker',title:'worker',running:false,updatedAt:0,live:false,blank:false})
  const events=[3,8].map((seq,i)=>({seq,type:'assistant/message',data:{turn:i+1,message:{content:[{type:'text',text:'[see](same.txt)'}]}}}))
  const state={tasks:[worker],chats:[],flows:{runs:[],workflows:[],templates:[]}}
  let revoke=false
  const catalog={db:{read:()=>state},assertTarget:async()=>{},list:async()=>directory,
    owner:()=>({...project,cwd:B,startDirectory:A}),ctx:{sessions:{get:()=>({readEvents:async()=>{
      if(revoke) delete worker.priorResults
      return [events[0],{seq:5,type:'workspace-root/change',data:{cwd:B}},events[1]]
    }})}}} as unknown as Catalog
  const link=(seq:number)=>referenceFile(catalog,'worker',workspaceId,path,{kind:'task',id:'record',label:'old',sessionId:'worker',workspaceId,seq})
  assert.equal(await link(3),join(A,path))
  assert.equal(await link(8),join(B,path))
  await assert.rejects(link(5))
  project.paths=[B]
  await assert.rejects(link(3),/目录/)
  assert.equal(await link(8),join(B,path))
  project.paths=[A,B]
  revoke=true
  await assert.rejects(link(3))
})

for (const lateRevocation of [false,true]) test('D04 authorized material redirect on the original Run · '+
  (lateRevocation?'withdrawal during pause':'grant intact'),async t=>{
  const {A,B,C,project,directory}=setup(t)
  const node={...newWorkflowNode('blocked',0,0,workspaceId),prompt:'核对',target:{kind:'existing' as const,sessionId:'worker'},
    materials:[{...source,root:A}],model:{provider:'fixture',model:'default'}}
  const sibling={...newWorkflowNode('peer',100,0,workspaceId),prompt:'独立'}
  const graph={...emptyWorkflow('flow','test',workspaceId),nodes:[node,sibling]}
  const origin:Task={kind:'chat',id:'change',chatId:'kun',sessionId:'kun',status:'running',title:'change',createdAt:0}
  project.paths=[B]
  project.path=B
  directory.sessions.push({id:'worker',title:'worker',workspaceId,cwd:B,live:true,blank:true,running:false,updatedAt:0})
  const state:KunState={active:'kun',chats:[{id:'kun',createdAt:0,title:'kun'}],flowRevision:0,events:[],history:[],tasks:[origin],
    flows:{workflows:[graph],templates:[],runs:[{id:'ticket',workflowId:'flow',workflow:structuredClone(graph),chatId:'kun',
      status:'running',confirmations:[],attempts:[{id:'done',nodeId:sibling.id,status:'passed',startedAt:'',number:1}]}]}}
  const db={read:()=>structuredClone(state),change:<T>(fn:(s:KunState)=>T)=>{
    const next=structuredClone(state)
    const result=fn(next)
    Object.assign(state,next)
    return result
  }}
  const sent:Task[]=[]
  const catalog={db,signal:new AbortController().signal,list:async()=>directory,owner:()=>({...project,cwd:B}),assertTarget:async()=>{},
    currentWorkspace:()=>project,accessible:async()=>true,ctx:{...modelContext(),attachments:{
      async saveFileStream({data}:{data:AsyncIterable<Buffer>}) {
        const parts:Buffer[]=[]
        for await (const part of data) parts.push(part)
        return {attachmentId:'sha256:'+sha(Buffer.concat(parts)),bytes:3,name:path}
      },async *readFileStream(){yield Buffer.from('two')},
    },fileUploads:{async uploadStream({data}:{data:AsyncIterable<Buffer>}) {
      for await(const _ of data) { /* Confirm EOF */ }
      return {receiptId:'receipt'}
    }}}} as unknown as Catalog
  const tasks={catalog,materials:new Materials(catalog),admit:async(job:Task,_parts:unknown,_sources:unknown,_follow:unknown,commit:()=>boolean)=>{
    if(commit()) sent.push(job)
    return job
  }} as unknown as Tasks
  const flows=new Workflows(tasks)
  flows.wake=()=>{}
  const [claim]=db.change(plan)
  await flows['dispatch'](claim)
  const get=()=>state.flows.runs[0]
  const failed=get().attempts.at(-1)!
  assert.equal(failed.status,'blocked')
  assert.equal(sent.length,0)
  const authorization='本次只给受阻项改用第二目录'
  const retry={action:'retry',runId:'ticket',nodeId:node.id,attemptId:failed.id}
  const redirect={index:0,root:B,authorization}
  const act=(redirects:unknown,text=authorization)=>control(tasks,flows,origin,{...retry,redirects},catalog.signal,text)
  assert.deepEqual(failed.result?.blockedMaterial,{index:0,workspaceId,root:A,path})
  await assert.rejects(act([redirect],'其他事项'),/授权/)
  await assert.rejects(act([{...redirect,root:C}]),/目录/)
  await assert.rejects(act([{...redirect,index:1}]),/材料/)
  await assert.rejects(act([redirect,redirect]),/重复/)
  await assert.rejects(flows.action({type:'retry',workflowId:'flow',runId:'ticket',nodeId:node.id,attemptId:failed.id,redirects:[redirect]}),/授权/)
  state.automation={bindings:[],receipts:[{runId:'ticket'}]} as unknown as KunState['automation']
  await assert.rejects(act([redirect]),/定时/)
  delete state.automation
  await flows.action({type:'pause',workflowId:'flow',runId:'ticket'})
  await act([redirect])
  assert.equal(db.change(plan).length,0)
  assert.ok(!JSON.stringify(get()).includes(authorization))
  if (lateRevocation) {
    project.paths=[C]
    project.path=C
    writeFileSync(join(C,path),'unrelated')
  }
  await flows.action({type:'resume',workflowId:'flow',runId:'ticket'})
  const [replacement,...others]=db.change(plan)
  assert.equal(others.length,0)
  await flows['dispatch'](replacement)
  if (lateRevocation) {
    assert.equal(sent.length,0)
    assert.equal(get().attempts.at(-1)?.status,'blocked')
    assert.equal(get().attempts.at(-1)?.result?.blockedMaterial?.root,B)
    assert.deepEqual(get().workflow,graph)
    return
  }
  assert.equal(sent.length,1)
  assert.equal(sent[0].sessionId,'worker')
  assert.equal(sent[0].ticketId,'ticket')
  assert.equal(sent[0].materialRecords?.[0].root,B)
  assert.equal(sent[0].materialRecords?.[0].digest,sha('two'))
  assert.deepEqual(get().attempts[1],failed)
  assert.deepEqual(get().workflow,graph)
  assert.equal(get().attempts[0].id,'done')
  assert.equal(get().attempts.length,3)
  await assert.rejects(act([redirect]))
})
