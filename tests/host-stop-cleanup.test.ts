import assert from 'node:assert/strict'
import test from 'node:test'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { installAgent } from '../src/host/agent.js'
import type { Catalog } from '../src/host/directory.js'
import { reconcileTask } from '../src/host/history.js'
import { Tasks } from '../src/host/tasks.js'
import type { MemoryStore } from '../src/memory/store.js'
import { closed, needsAttention, taskStatus, type Task } from '../src/shared/protocol.js'

const sessionId='ordinary' as SessionId
const workspaceId='project'
const task:Task={id:'job',kind:'dispatch',title:'job',createdAt:1,sessionId,workspaceId,chatId:'chat',
  status:'running',acceptedSeq:1,messageSeq:3}

for (const exclusive of [true,false]) test('stop waits for a terminal native receipt, exclusive='+exclusive,async()=>{
  const row={...task}
  const state={active:'chat',tasks:[row],flows:{workflows:[],runs:[],templates:[]}}
  const event=(seq:number,type:SessionEvent['type'],data:unknown)=>({seq,time:seq,type,data}) as SessionEvent
  const events=[event(2,'turn/start',{turn:1}),event(3,'user/message',{source:{kind:'user',rpcId:row.id}})]
  if (!exclusive) events.push(event(4,'user/message',{source:{kind:'agent-message'}}))
  const session={seq:events.at(-1)!.seq,readEvents:async()=>events}
  let cancellations=0
  const tasks=new Tasks({
    db:{read:()=>structuredClone(state),change:(apply:(s:typeof state)=>unknown)=>apply(state)},
    signal:new AbortController().signal,owner:()=>({id:workspaceId}),assertTarget:async()=>{},
    list:async()=>({workspaces:[{id:workspaceId}],sessions:[{id:sessionId,workspaceId}]}),
    ctx:{on(){},sessions:{get:()=>session},sessionController:{
      state:()=>({running:true,queue:[]}),cancel(){cancellations++;return {accepted:true}},
    }},
  } as unknown as Catalog)
  const stopped=await tasks.stop(row.id)
  assert.equal(cancellations,exclusive ? 1 : 0)
  assert.equal(stopped.status,'running')
  assert.equal(closed(row),false)
  assert.equal(taskStatus(row,state),'已停止协调 · 原轮次待核对')
  assert.ok(needsAttention(taskStatus(row,state)))
  const end=(kind:string)=>event(6,'turn/end',{turn:1,reason:{kind}})
  const cancelled=reconcileTask(row,[...events,end('aborted')])
  assert.equal(taskStatus(cancelled,state),'已取消')
  const reply=event(5,'assistant/message',{turn:1,message:{content:[{type:'text',text:'done'}]}})
  const returned=reconcileTask(row,[...events,reply,end('completed')])
  assert.equal(taskStatus(returned,state),'已停止协调 · 原轮次已返回')
})

function deferred() {
  let release!:()=>void
  const ready=new Promise<void>(resolve=>{release=resolve})
  return {ready,release}
}

// Agent-owned fibers outlive a disabled plugin unless explicitly disposed.
// Model a suspended resolveAgent and asynchronous Cordis inject independently.
async function harness() {
  const tools=new Set<string>()
  type BoundTool={name:string;execute:(args:unknown,exec:unknown)=>Promise<unknown>}
  const captured=new Map<string,BoundTool>()
  const callbacks:((arg:unknown)=>Promise<void>)[]=[]
  const cleanup:(()=>Promise<void>)[]=[]
  const resolve=deferred(),reader=deferred()
  const fiber={isLive:true}
  const agent={id:sessionId,ctx:{fiber,inject(keys:string[],setup:(scope:unknown)=>void){
    const local:string[]=[]
    setup({tools:{register(tool:BoundTool){local.push(tool.name);tools.add(tool.name);captured.set(tool.name,tool)}},
      systemPrompt:{section(){},getSectionOrder:()=>1}})
    const pending=local.includes('kun_read_reference') ? reader.ready : Promise.resolve()
    return Object.assign(pending,{dispose(){for (const name of local) tools.delete(name)}})
  }}}
  const flow={nodes:[{id:'node',target:{kind:'existing'},expect:'review'}]}
  const state={tasks:[{...task,kind:'workflow',nodeId:'node',citations:[{kind:'session'}]}],
    flows:{runs:[{workflow:flow,attempts:[{id:task.id}]}]}}
  const excluded=new Set<string>()
  let live=false,closedStore=false
  const catalog={
    db:{read(){if (closedStore) throw new Error('store closed');return state}},excluded,signal:new AbortController().signal,
    ctx:{
      on(name:string,fn:(arg:unknown)=>Promise<void>){if (name==='agent/created') callbacks.push(fn)},
      effect(fn:()=>()=>Promise<void>){cleanup.push(fn())},
      agents:{list:()=>[],get:()=>live ? agent : undefined},
      sessionController:{async resolveAgent(){await resolve.ready;live=true;return {agent}}},
    },
  } as unknown as Catalog
  const tasks=new Tasks(catalog)
  const prepare=await installAgent(catalog,{} as MemoryStore,tasks)
  return {tools,resolve,reader,prepare,excluded,fiber,
    invoke:(name:string)=>captured.get(name)!.execute({verdict:'passed'},{agent,signal:new AbortController().signal}),
    create:()=>callbacks.at(-1)!({agent}),
    review:()=>tasks.prepareOutcome!(sessionId,state.tasks[0] as Task),
    disable:async()=>{await Promise.all(cleanup.map(dispose=>dispose()));closedStore=true}}
}

test('disabling Kun during native agent resolution leaves no evidence or citation tool',async()=>{
  const app=await harness()
  const pending=app.review()
  await app.disable()
  app.resolve.release()
  await pending
  app.reader.release()
  await app.prepare(sessionId)
  assert.deepEqual([...app.tools],[])
})

test('disabling Kun while its citation reader loads prevents later coordination tool registration',async()=>{
  const app=await harness()
  app.excluded.add(sessionId)
  const pending=app.create()
  assert.ok(app.tools.has('kun_read_reference'))
  await app.disable()
  app.reader.release()
  await pending
  assert.deepEqual([...app.tools],[])
})

test('active ordinary Session retains just its scoped tools until Kun is disabled',async()=>{
  const app=await harness()
  app.resolve.release()
  await app.review()
  app.reader.release()
  await app.prepare(sessionId)
  assert.deepEqual([...app.tools],['kun_review_result','kun_read_reference'])
  await app.disable()
  assert.deepEqual([...app.tools],[])
})

test('tool bindings retained by a running turn cannot reopen a disposed Kun store',async()=>{
  const app=await harness()
  app.resolve.release()
  await app.review()
  app.reader.release()
  await app.prepare(sessionId)
  await app.disable()
  for (const name of ['kun_read_reference','kun_review_result'])
    await assert.rejects(app.invoke(name),/Kun 已停用/)
})

test('an unloading Agent cannot accept new tools after a deferred resolution',async()=>{
  const app=await harness()
  const pending=app.review()
  app.fiber.isLive=false
  app.resolve.release()
  app.reader.release()
  await pending
  app.excluded.add(sessionId)
  await app.prepare(sessionId)
  await app.create()
  assert.deepEqual([...app.tools],[])
  await app.disable()
})
