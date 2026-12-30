import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { KunState, Task } from '../src/shared/protocol.js'
import type { Catalog } from '../src/host/directory.js'
import type { InboxSettlement } from '@deepseek-ai/dsh-agent/types'
import { retireCancelledUpdates } from '../src/host/participation.js'
import { Tasks } from '../src/host/tasks.js'
import { reconcileTask, originalReply } from '../src/host/history.js'

function task():Task {
  return {id:randomUUID(),chatId:'chat',sessionId:'chat',title:'预算',kind:'chat',createdAt:1,status:'sending',unconfirmed:true}
}
function user(rpcId:string,seq=2,kind='user') {
  return {type:'user/message',time:seq,seq,data:{id:'message-'+seq,source:{kind,rpcId},content:[{type:'text',text:'继续'}]}}
}
function turn(turn:number,seq:number,first:ReturnType<typeof user>,reason:object={kind:'completed'}) {
  return [{type:'turn/start',time:seq,seq,data:{turn}},first,
    {type:'assistant/message',time:seq+2,seq:seq+2,data:{turn,message:{content:[{type:'text',text:'answer '+turn}]}}},
    {type:'turn/end',time:seq+3,seq:seq+3,data:{turn,reason}}] as unknown as SessionEvent[]
}

test('host disposal and interrupted turns can only continue from the next native resume',()=>{
  for(const reason of [{kind:'interrupted'},{kind:'aborted',reason:{kind:'disposed'}}]){
    const t=task()
    const first=turn(1,1,user(t.id),reason)
    const stopped=reconcileTask(t,first)
    assert.equal(stopped.status,'unknown')
    assert.equal(stopped.endedAt,undefined)
    const restored=[...first,...turn(2,5,user('',6,'session-auto-resume'),reason),
      ...turn(3,9,user('',10,'session-auto-resume'))]
    const final=reconcileTask(stopped,restored)
    assert.equal(final.status,'completed')
    assert.equal(final.messageSeq,2)
    assert.equal(final.turn,1)
    assert.equal(final.evidence?.replyTurn,3)
    assert.equal(originalReply(final,restored),'answer 3')
    assert.deepEqual(final.evidence?.resumes,[6,10])
    for (const kind of ['user','schedule','retry','agent-message']) {
      const unrelated=[...first,...turn(2,5,user('other',6,kind),reason),...turn(3,9,user('',10,'session-auto-resume'))]
      const check=reconcileTask(stopped,unrelated)
      assert.equal(check.status,'unknown',kind)
      assert.equal(check.evidence?.resumes,undefined)
    }
  }
})
test('a native cancellation or tool error cannot turn into a successful continuation',()=>{
  const t=task()
  for(const [reason,status] of [[{kind:'aborted',reason:{kind:'user'}},'cancelled'],[{kind:'error'},'failed']] as const) {
    const result=reconcileTask(t,[...turn(1,1,user(t.id),reason),...turn(2,5,user('',6,'session-auto-resume'))])
    assert.equal(result.status,status)
    assert.equal(result.evidence?.resumes,undefined)
  }
})

function transport(mode:'lost'|'busy'|'unknown'|'transient'){
  let calls=0
  let available=mode!=='transient'
  const events:SessionEvent[]=[]
  const live={seq:0,readEvents:async()=>events}
  const state={active:'chat',tasks:[],chats:[{id:'chat'}],flows:{workflows:[],runs:[],templates:[]}} as unknown as KunState
  const catalog={
    signal:new AbortController().signal,
    db:{read:()=>structuredClone(state),change:(apply:(s:KunState)=>unknown)=>apply(state)},
    list:async()=>({workspaces:[],sessions:[]}),ensureChat:async()=>{},
    ctx:{on(){},agents:{get:()=>undefined},sessions:{get:()=>live,flush:async()=>available},
      sessionController:{async prompt({requestId}:{requestId:string}) {
        calls++
        if(mode==='lost'||mode==='transient') events.push(...turn(1,1,user(requestId)))
        if(mode==='busy') throw Object.assign(Error('busy'),{code:'session/agent-busy'})
        throw Error('synthetic RPC disconnected after submission')
      }}},
  } as unknown as Catalog
  const tasks=new Tasks(catalog)
  return {tasks,state,events,recover:async()=>{available=true;await tasks.recover()},calls:()=>calls}
}
const message=()=>({id:randomUUID(),chatId:'chat',mode:'queue' as const,text:'预算'})
test('native durable completion outranks a lost RPC response, including after a failed flush',async()=>{
  for(const mode of ['lost','transient'] as const) {
    const f=transport(mode)
    const input=message()
    const reply=await f.tasks.send(input)
    assert.equal(reply.status,mode==='transient'?'unknown':'completed')
    await f.recover()
    const again=await f.tasks.send(input)
    assert.equal(again.acceptedSeq,2)
    assert.equal(again.unconfirmed,undefined)
    assert.equal(again.evidence?.replySeq,3)
    assert.equal(again.status,'completed')
    assert.equal(f.calls(),1)
  }
})
test('no native receipt leaves an intent pending, known rejection does not',async()=>{
  const f=transport('unknown')
  const input=message()
  assert.equal((await f.tasks.send(input)).status,'unknown')
  await f.recover()
  await assert.rejects(f.tasks.send(message()),/相同委托仍待核对/)
  assert.equal(f.calls(),1)
  f.events.push(...turn(1,1,user(input.id)))
  await f.recover()
  assert.equal((await f.tasks.send(input)).status,'completed')
  assert.equal(f.calls(),1)
  const rejected=transport('busy')
  const result=await rejected.tasks.send(message())
  assert.equal(result.status,'failed')
  assert.equal(result.unconfirmed,undefined)
})

test('explicit successive additions can share one native reply, unrelated requests still need reconciliation',async()=>{
  for (const kind of ['chain','separate','unrelated','moved','sibling','third-input']) {
    const {tasks,state,events}=transport('unknown')
    const a:Task={...task(),kind:'dispatch',sessionId:'work',workspaceId:'project',ticketId:'same'}
    const b:Task={...a,id:randomUUID(),continues:a.id}
    const c:Task={...a,id:randomUUID(),continues:b.id}
    if(kind==='separate') c.ticketId='other'
    if(kind==='unrelated') delete c.continues
    if(kind==='moved') c.workspaceId='other'
    if(kind==='sibling') c.continues=a.id
    state.tasks.push(a,b,c)
    const [begin,first,reply,end]=turn(1,1,user(a.id))
    events.push(begin,first,user(b.id,3) as unknown as SessionEvent,user(c.id,4) as unknown as SessionEvent)
    if(kind==='third-input') events.push(user('unknown',5) as unknown as SessionEvent)
    events.push({...reply,seq:6 as SessionEvent['seq']},{...end,seq:7 as SessionEvent['seq']})
    await tasks.reconcile('work',true)
    for(const row of state.tasks) {
      const joint=kind==='chain'||kind==='sibling'
      assert.equal(!!row.evidence?.ambiguous,!joint,kind)
      if (joint) {
        assert.equal(row.status,'completed')
        assert.equal(row.evidence?.replySeq,6)
        assert.equal(originalReply(row,events),'answer 1')
      }
    }
    assert.deepEqual(state.tasks.map(t=>t.messageSeq),[2,3,4])
  }
})

test('DSH 0.4 injected metadata does not displace an auto-resume or attach a second schedule delivery',()=>{
  const t=task()
  const first=turn(1,1,user(t.id),{kind:'interrupted'})
  const resumed=turn(2,8,user('',9,'session-auto-resume'))
  const notice=user('',7,'schedule').data
  const events=(target:string)=>[...first,
    {type:'agent/inbox/spliced',seq:5,data:{target,start:0,inserted:[notice]}},
    {...resumed[0],seq:6},{type:'user/message',seq:7,data:notice},
    {type:'user/message',seq:8,data:{id:'clock',source:{kind:'time-context',form:'snapshot'}}},
    ...resumed.slice(1),
  ] as unknown as SessionEvent[]
  assert.deepEqual(reconcileTask(t,events('next-step')).evidence?.resumes,[9])
  assert.equal(reconcileTask(t,events('next-turn')).evidence?.resumes,undefined)
})

test('an uncommitted step claim is canceled only by an exact native settlement',async()=>{
  for (const scenario of ['cancel','admitting','committed','other','stale','returned','invalid','legacy']) {
    const f=transport('unknown')
    const t=task()
    const msg=user(t.id).data
    const splice=(seq:number,inserted:unknown[],removedCount:number)=>({
      type:'agent/inbox/spliced',time:seq,seq,data:{target:'next-turn',start:0,inserted,removedCount},
    }) as unknown as SessionEvent
    f.state.tasks.push(t)
    f.events.push(splice(1,[msg],0),splice(2,[],1))
    const settled={id:scenario==='other'?'different':msg.id,rpcId:t.id,
      outcome:scenario==='committed'?'committed':'canceled',seq:scenario==='stale'?0:3}
    if (scenario!=='admitting') f.events.push({seq:3,time:3,type:'turn/end',data:{turn:1,reason:{kind:'aborted'}}} as unknown as SessionEvent)
    if (scenario==='returned') f.events.push(splice(4,[msg],0))
    const projection={admitting:scenario==='admitting'?[msg]:[],settled:scenario==='admitting'?[]:[settled]}
    Object.assign(f.tasks.catalog.ctx,{sessionProjections:{getProjections:()=>({
      values:scenario==='legacy'?{}:{admitting:projection},
      meta:{admitting:{error:scenario==='invalid'}},
    })}})
    await f.tasks.reconcile(t.sessionId)
    assert.equal(t.status,scenario==='cancel'?'cancelled':'accepted',scenario)
    assert.equal(t.evidence?.reason,scenario==='cancel'?'removed-before-start':undefined)
    assert.equal(t.messageSeq,undefined)
    assert.equal(f.calls(),0)
  }
})

test('step cancellations cannot retire a requeued update or one from a different request',()=>{
  const msg=user('request').data
  const splice=(seq:number,inserted:unknown[],removedCount:number)=>({
    type:'agent/inbox/spliced',time:seq,seq,data:{target:'next-turn',start:0,inserted,removedCount},
  }) as unknown as SessionEvent
  const settlement={id:msg.id,rpcId:'request',outcome:'canceled',seq:3} as InboxSettlement
  const events=[splice(1,[msg],0),splice(2,[],1),{seq:3,type:'turn/end'} as SessionEvent]
  for (const scenario of ['cancel','empty','returned','other','newer','early']) {
    const t=task()
    t.updates=[{messageId:msg.id,requestId:'request',pending:true,seq:scenario==='newer'?5:1,time:1}]
    const log=scenario==='empty'?[]:scenario==='returned'?[...events,splice(4,[msg],0)]:events
    retireCancelledUpdates(t,log,[{...settlement,...(scenario==='other' ? {rpcId:'other'} : {}),
      ...(scenario==='early' ? {seq:4 as InboxSettlement['seq']} : {})}])
    assert.equal(t.updates.length,scenario==='cancel'?0:1,scenario)
  }
})

test('cold recovery uses one read-only cut and ignores interrupted or synthetic cancellations',async()=>{
  for (const scenario of ['cancel','synthetic','interrupted','interrupted-step','error','legacy','read-error']) {
    const f=transport('unknown')
    const t=task()
    const msg=user(t.id).data
    f.state.tasks.push(t)
    const splice=(seq:number,inserted:unknown[],removedCount:number)=>({
      type:'agent/inbox/spliced',time:seq,seq,data:{target:'next-turn',start:0,inserted,removedCount},
    }) as unknown as SessionEvent
    const events=[splice(0,[msg],0),splice(1,[],1)]
    if (scenario==='interrupted-step') events.push({type:'step/end',seq:2} as SessionEvent)
    const kind=scenario.startsWith('interrupted')?'interrupted':'aborted'
    events.push({type:'turn/end',seq:events.length,data:{turn:1,reason:{kind}}} as SessionEvent)
    const settled=[{id:msg.id,rpcId:t.id,outcome:'canceled',seq:2}]
    let reads=0,disposed=0
    const data={readEvents:async()=>{
      reads++
      if (scenario==='read-error') throw new Error('cold read failed')
      return events
    }}
    Object.assign(f.tasks.catalog.ctx,{
      sessions:{get:()=>undefined},
      sessionQuery:{readSession:async()=>({events:await data.readEvents()}),observeSession:async(id:string,options:{projectionMode:string})=>{
        assert.equal(id,t.sessionId)
        assert.equal(options.projectionMode,'none')
        return {data,source:'prepared',persistedEventCount:scenario==='synthetic'?2:events.length,
          [Symbol.dispose]:()=>{disposed++}}
      }},
      sessionProjections:{getProjections:(source:unknown,keys:string[])=>{
        assert.equal(source,data)
        assert.deepEqual(keys,['admitting'])
        assert.equal(disposed,0)
        return {values:scenario==='legacy'?{}:{admitting:{settled}},meta:{admitting:{error:scenario==='error'}}}
      }},
    })
    const reconcile=f.tasks.reconcile(t.sessionId,true)
    if (scenario==='read-error') await assert.rejects(reconcile,/cold read failed/)
    else {
      await reconcile
      assert.equal(t.status,scenario==='cancel'?'cancelled':'unknown',scenario)
    }
    assert.equal(reads,1)
    assert.equal(disposed,1)
    assert.equal(f.calls(),0)
  }
})
