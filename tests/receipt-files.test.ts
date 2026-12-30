import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Catalog } from '../src/host/directory.js'
import { Tasks } from '../src/host/tasks.js'
import { workflowAccess } from '../src/host/workflow-access.js'
import type { Citation, Directory, FileRef, KunState, Task } from '../src/shared/protocol.js'

function example(t:TestContext) {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'kun-original-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const ref:FileRef={seq:1,kind:'files',path:'mini.md',storedName:'mini.md',size:5,digest:createHash('sha256').update('board').digest('hex')}
  writeFileSync(join(dir,ref.path),'board')
  const events=[{seq:1,type:'deliverables/presented',data:{turn:1,files:[{path:ref.path}]},time:Date.now()+100}]
  const source:Task={id:'r',sessionId:'s',workspaceId:'A',workflowId:'f',chatId:'earlier',kind:'workflow',
    title:'task',createdAt:1,status:'completed',cleared:true,turn:1,evidence:{files:[ref],exits:[],replySeq:3}}
  const cite:Citation={kind:'file',id:'s',path:ref.path,seq:ref.seq,label:'mini',workspaceId:'A',taskId:'r',workflowId:'f'}
  const dest:Task={id:'d',sessionId:'kun',workspaceId:'A',chatId:'kun',kind:'chat',title:'answer',acceptedSeq:1,
    createdAt:2,status:'sending',citations:[cite]}
  const state={active:'kun',chats:[{id:'kun',title:'answer'}],tasks:[source,dest],flows:{templates:[],runs:[],
    workflows:[{id:'f',workspaceId:'A',nodes:[{workspaceId:'A',target:{kind:'subflow',
      workflow:{id:'child',workspaceId:'B',nodes:[]}}}]}]}} as unknown as KunState
  const probe={other:true,issued:0,copied:false,hook:(_stage:string)=>{}}
  const directory=()=>({workspaces:probe.other?[{id:'A'},{id:'B'}]:[{id:'A'}],
    sessions:[{id:'s',workspaceId:'A'}]}) as Directory
  const catalog={
    db:{read:()=>structuredClone(state)},signal:new AbortController().signal,
    async list(){return directory()},async assertTarget(){},async accessible(){return true},
    owner:(id:string)=>id==='s'?{id:'A',path:dir}:undefined,
    currentWorkspace:(id:string)=>id==='B' && !probe.other?undefined:{id,path:dir},
    ctx:{on(){},attachments:{async *readFileStream(){yield Buffer.from('board');probe.hook('events')}},sessions:{get:()=>({async readEvents(){probe.hook('events');return events}})},fileUploads:{
      async uploadStream({data}:{data:AsyncIterable<Uint8Array>}){
        for await(const bytes of data) {
          assert.equal(Buffer.from(bytes).toString(),'board')
          probe.copied=true
          probe.hook('copy')
        }
        probe.issued++
        return {receiptId:'safe'}
      }
    }}
  } as unknown as Catalog
  const tasks=new Tasks(catalog)
  const attach=()=>tasks.contents({id:'d',chatId:'kun',mode:'queue',text:'',citations:[cite]},dest,'',[])
  return {source,ref,cite,dest,probe,tasks,attach,access:()=>workflowAccess(state,directory())}
}

test('a workflow attachment in a later conversation keeps the original graph permission even after panel clearing',t=>{
  const {cite,access,probe,dest}=example(t)
  assert.equal(access().historyIssue('kun'),'')
  assert.equal(access().presentTask(dest).citations?.[0].label,'mini')
  probe.other=false
  assert.match(access().historyIssue('kun'),/失权/)
  assert.deepEqual(access().presentTask(dest).citations,[])
  probe.other=true
  assert.equal(access().historyIssue('kun'),'')
  for(const patch of [{path:'alien'},{seq:2},{taskId:'other'},{taskId:undefined},{workflowId:'bad'}]){
    dest.citations=[{...cite,...patch}]
    assert.match(access().historyIssue('kun'),/失权/)
  }
  // A Session file and old unspecialized chips have their own source.
  dest.citations=[{...cite,taskId:undefined,workflowId:undefined}]
  probe.other=false
  assert.equal(access().historyIssue('kun'),'')
  dest.citations=[{kind:'task',id:'r',label:'old'}]
  assert.match(access().historyIssue('kun'),/失权/)
  probe.other=true
  assert.equal(access().historyIssue('kun'),'')
  dest.citations=[{kind:'task',id:'r',sessionId:'moved',label:'wrong'}]
  assert.match(access().historyIssue('kun'),/失权/)
})

test('a task preview revalidates the exact file and related grants after reading it',async t=>{
  const {tasks,ref,probe,source}=example(t)
  const view=()=>tasks.openArtifact('s',ref,'r')
  assert.equal((await view()).text,'board')
  await assert.rejects(tasks.openArtifact('s',{...ref,seq:2},'r'),/文件/)
  await assert.rejects(tasks.openArtifact('s',ref,'other'),/找不到/)
  probe.hook=stage=>{if(stage==='events')probe.other=false}
  await assert.rejects(view(),/不可访问/)
  assert.equal((await tasks.openArtifact('s',{seq:1,kind:'files',path:'mini.md'})).text,'board')
  probe.other=true
  probe.hook=stage=>{if(stage==='events')source.evidence!.files=[]}
  await assert.rejects(view(),/文件/)
})

test('a file copied from a task needs the sibling project and original receipt through EOF',async t=>{
  for(const change of ['grant','file','receipt','ok']){
    const {attach,probe,source}=example(t)
    probe.hook=stage=>{
      if(stage!=='copy')return
      if(change==='grant')probe.other=false
      if(change==='file')source.evidence!.files=[]
      if(change==='receipt')source.evidence!.replySeq=10
    }
    if(change==='ok')assert.deepEqual((await attach())[0],{type:'file',receiptId:'safe'})
    else await assert.rejects(attach(),/项目|回执|文件|失效|访问/)
    assert.equal(probe.copied,true)
    assert.equal(probe.issued,change==='ok'?1:0)
  }
})
