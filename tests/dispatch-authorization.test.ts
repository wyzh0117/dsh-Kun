import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Tasks } from '../src/host/tasks.js'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { Catalog } from '../src/host/directory.js'
import type { Store } from '../src/host/store.js'
import type { Task, Target } from '../src/shared/protocol.js'

// Distinguish a header retained by the registry, the visible directory,
// and the authoritative role projection. They can change independently.
function fixture(change: string) {
  const prior: Task = { id:'prior', sessionId:'b', workspaceId:'B', chatId:'k', title:'example',
    createdAt:1, kind:'dispatch', status:'completed', turn:1, evidence:{replySeq:4,files:[],exits:[]} }
  const state = { active:'k', tasks:[prior], flows:{workflows:[],templates:[],runs:[]} }
  const trace:string[] = []
  let read = false
  let refreshed = false
  const tasks = new Tasks({
    signal:new AbortController().signal,
    db:{read:()=>structuredClone(state),change:(f:(s:typeof state)=>unknown)=>f(state)},
    ensureChat:async()=>{},
    owner:(id:string)=>refreshed && change==='archive-'+id ? undefined : {id:id.toUpperCase()},
    async assertTarget({sessionId}:Target) {
      trace.push((read?'final-':'early-')+sessionId)
      if (read && change==='projection-'+sessionId) throw Error('role changed')
    },
    async list() {
      refreshed=read
      if (refreshed && change==='receipt') prior.evidence!.replySeq=5
      return {
        workspaces:['A','B','C'].filter(id=>!refreshed || change!=='workspace-'+id).map(id=>({id})),
        sessions:['a','b','c'].filter(id=>!refreshed || change!=='row-'+id)
          .map(id=>({id,workspaceId:id.toUpperCase()})),
      }
    },
    ctx:{on(){}, sessions:{get:()=>({readEvents:async()=>{
      read=true
      return [{type:'assistant/message',seq:4,data:{turn:1,message:{content:[{type:'text',text:'sample'}]}}}]
    }})}, sessionController:{prompt(){
      trace.push('prompt')
      throw Error('synthetic transport stop')
    }}},
  } as unknown as Catalog)
  const send = (chat=false)=>tasks.send({
    id:'00000000-0000-4000-8000-000000000001',chatId:'k',mode:'queue',text:'example',
    ...(chat?{}:{target:{sessionId:'a',workspaceId:'A'}}),
    citations:[{kind:'task',id:prior.id,label:'example'}],
  })
  return {send,trace}
}

test('late loss of either workspace, session, live role or cited receipt prevents a native attempt',async()=>{
  for(const change of ['workspace-A','workspace-B','row-a','row-b','projection-a','projection-b','archive-a','archive-b','receipt']){
    const {send,trace}=fixture(change)
    const result=await send()
    assert.ok(trace.includes('early-a') && trace.includes('early-b'),change)
    assert.equal(trace.includes('prompt'),false,change)
    assert.equal(result.status,'failed',change)
    assert.equal(result.unconfirmed,undefined,change)
  }
})

test('unrelated permission changes do not prevent a checked cross-project dispatch',async()=>{
  for(const change of ['none','workspace-C','row-c']){
    const {send,trace}=fixture(change)
    await send()
    assert.deepEqual(trace.filter(x=>x.startsWith('final-')).sort(),['final-a','final-b'])
    assert.equal(trace.filter(x=>x==='prompt').length,1)
  }
})

test('a direct Kun chat rechecks its citation without inheriting an unrelated project',async()=>{
  for(const change of ['workspace-A','projection-b','none']){
    const {send,trace}=fixture(change)
    await send(true)
    assert.equal(trace.includes('prompt'),change!=='projection-b')
    assert.equal(trace.includes('final-k'),false)
  }
})

// The role seen by a completed projection can change while the peer's
// projection is pending. Real Catalog with a synthetic DSH registry.
function changingCatalog(mode:string,dir:string) {
  const ids=['a','b']
  const roles=new Map(ids.map(id=>[id,'standard']))
  const archivedSessionIds:string[]=[]
  let promptCount=0
  const work=ids.map(id=>({id:id.toUpperCase(),defaultEnvironmentId:id,title:id,
    getSessionHeaders:()=>[{id,agentPreset:'standard'}]}))
  const mainDirectory=(id:string)=>realpathSync(id==='a'?'src':'tests')
  const project=({id}:{id:string})=>({kind:'sequenced',values:{agentPreset:roles.get(id)}})
  const ctx={
    on(){},workspaceRegistry:{archivedSessionIds,environments:{mainDirectory,get:(id:string)=>({id,resources:[{path:mainDirectory(id)}]})},list:()=>work,get:(id:string)=>work.find(w=>w.id===id)},
    sessions:{get:(id:string)=>({id})},sessionProjections:{getProjections:project,getProjectionsFromCache:project},
    sessionController:{
      list:async()=>{
        if (mode==='late-archive') archivedSessionIds.push('a')
        return {items:ids.map(sessionId=>({sessionId}))}
      },
      async projections({sessionId:id}:{sessionId:string}){
        if(id===(mode.endsWith('-b')?'a':'b')) {
          await new Promise<void>(resolve=>setImmediate(resolve))
          if(mode.startsWith('role-')) roles.set(mode.slice(-1),'superagent')
          if(mode.startsWith('archive-')) archivedSessionIds.push(mode.slice(-1))
        }
        return project({id})
      },
      prompt(){promptCount++;throw Error('synthetic')}
    },
  } as unknown as Context
  const target:Task={id:'next',chatId:'k',kind:'dispatch',workspaceId:'A',sessionId:'a',createdAt:2,title:'new',
    status:'sending',citations:[{kind:'task',id:'prior',label:'prior'}]}
  const prior={id:'prior',chatId:'k',sessionId:'b',workspaceId:'B',title:'prior',status:'completed',kind:'dispatch',createdAt:1}
  const state={active:'k',chats:[],tasks:[prior,target],flows:{workflows:[],templates:[],runs:[]}}
  const db={read:()=>state,change:(f:(s:typeof state)=>unknown)=>f(state)} as unknown as Store
  const catalog=new Catalog(ctx,db,dir,new AbortController().signal)
  return {catalog,promptCount:()=>promptCount,target,prior}
}

test('role and archive changes while awaiting a peer are checked before native submission in both directions',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'kun-role-peer-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  for (const mode of ['normal','role-a','role-b','archive-a','archive-b']) {
    const {catalog,promptCount,target,prior}=changingCatalog(mode,dir)
    await new Tasks(catalog).admit(target,[{type:'text',text:'synthetic'}],[prior])
    assert.equal(promptCount(),mode==='normal'?1:0,mode)
  }
})

test('a session archived during a directory request is omitted from the same directory read',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'kun-role-index-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const {catalog}=changingCatalog('late-archive',dir)
  assert.deepEqual((await catalog.list()).sessions.map(s=>s.id),['b'])
})

test('a staged material still needs its source scope at the last directory refresh before native admission',async()=>{
  for (const visible of [false,true]) {
    let sourceVisible=true
    let attempts=0
    const material={kind:'path' as const,workspaceId:'B',path:'approved.txt'}
    const task:Task={id:'recipient',sessionId:'a',workspaceId:'A',chatId:'kun',status:'sending',
      createdAt:1,title:'只交指定的文件',kind:'dispatch',unconfirmed:true,
      materialRecords:[{source:material,at:1,size:10,name:'approved.txt',digest:'digest'}]}
    const state={active:'kun',tasks:[task],flows:{workflows:[],templates:[],runs:[]}}
    const tasks=new Tasks({
      db:{read:()=>structuredClone(state),change:(f:(s:typeof state)=>unknown)=>f(state)},
      signal:new AbortController().signal,
      accessible:async()=>sourceVisible,
      owner:()=>({id:'A'}),
      assertTarget:async()=>{sourceVisible=visible},
      list:async()=>({workspaces:sourceVisible?[{id:'A'},{id:'B'}]:[{id:'A'}],sessions:[{id:'a',workspaceId:'A'}]}),
      ctx:{on(){},sessions:{get:()=>null},sessionController:{prompt(){attempts++;throw Object.assign(Error('end of fixture'),{code:'session/not-found'})}}},
    } as unknown as Catalog)
    tasks.reconcile=async()=>{}
    const result=await tasks.admit(task,[])
    assert.equal(attempts,Number(visible))
    if (!visible) assert.match(result?.error??'',/材料/)
  }
})
