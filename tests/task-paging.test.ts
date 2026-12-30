import assert from 'node:assert/strict'
import test from 'node:test'
import { installAgent } from '../src/host/agent.js'
import type { Catalog } from '../src/host/directory.js'
import type { MemoryStore } from '../src/memory/store.js'

type Page = {
  sessions: {id:string}[]; tasks: {id:string}[]; workspaces: {id:string}[]
  total: number; totalTasks: number; nextOffset: number|null; nextWorkspaceOffset: number|null; nextTaskOffset: number|null; readReply?:string
}
type Tool = {
  name: string
  parameters: {properties: Record<string, {type:string; minimum?:number}>}
  execute: (args: Record<string,unknown>, execution: unknown) => Promise<unknown>
}

// Use the registered tool and its native pre-step hook, with no live Host or model.
async function fixture(onRead?:()=>void,candidates:()=>unknown[]=()=>[]) {
  const tools = new Map<string,Tool>()
  const hooks = new Map<string,(...args:unknown[])=>unknown>()
  const agent = {
    id:'kun', session:{readEvents:async()=>[],surface:{nodes:[]}},
    ctx:{inject: (_names:string[], setup:(scope:unknown)=>void) => setup({
      tools:{register:(tool:Tool)=>tools.set(tool.name,tool)},
      systemPrompt:{section(){},getSectionOrder:()=>1},
    })},
  }
  const make = (n:number, sessionId='a', workspaceId='alpha') => ({
    id:'t'+n, sessionId, workspaceId, kind:'dispatch', status:'completed', createdAt:n,
    title:n===1?'oldest':'work', turn:n, evidence:{replySeq:n,files:[],exits:[]},
  })
  const tasks = [
    {id:'ask',sessionId:'kun',kind:'chat',workspaceId:undefined as string|undefined},
    ...Array.from({length:27},(_,i)=>make(i+1)),
    {...make(28),cleared:true}, make(29,'a','beta'), make(30,'b'), make(31,'c','beta'),
    {...make(32),workflowId:'inaccessible'}, {...make(33),kind:'chat'},
  ]
  const directory = {
    workspaces:['alpha','beta'].map(id=>({id,name:id})),
    sessions:['a','b','c'].map(id=>({id,title:id,workspaceId:id==='c'?'beta':'alpha'})),
  }
  const reads:string[] = []
  const workflows:unknown[]=[]
  const catalog = {
    list:async()=>directory, excluded:new Set(['kun']),
    db:{read:()=>structuredClone({active:'kun',tasks,flows:{workflows,templates:[],runs:[]}})},
    assertTarget:async({sessionId}: {sessionId:string})=>assert.equal(sessionId,'a'),
    ctx:{
      on:(name:string,fn:(...args:unknown[])=>unknown)=>hooks.set(name,fn),
      effect(){}, agents:{list:()=>[agent]}, tokenMeter:{contextPressure:()=>({})},
      sessions:{get:()=>undefined},
      sessionQuery:{readSession:async(id:string)=>{
        reads.push(id)
        onRead?.()
        return {events:[1,27,28].map(seq=>({type:'assistant/message',seq,
          data:{turn:seq,message:{content:[{type:'text',text:'answer '+seq}]}}}))}
      }},
    },
  } as unknown as Catalog
  await installAgent(catalog,{candidates,used(){}} as unknown as MemoryStore)
  const signal = new AbortController().signal
  const messages = [{source:{kind:'user',rpcId:'ask'},content:[{type:'text',text:'Find the earlier task'}]}]
  await hooks.get('agent/pre-step')!({agent,signal,step:1,messages},async()=>({kind:'enter',messages}))
  const tool = tools.get('kun_sessions')!
  const call = (input:Record<string,unknown>)=>tool.execute(input,{agent,signal})
  return {agent,hooks,signal,tool,tools,reads,directory,tasks,workflows,call,page:(args:Record<string,unknown>)=>call(args) as Promise<Page>}
}

test('kun_sessions pages all receipts on a single Session page and reads only the exact requested reply', async()=>{
  const {page,call,reads} = await fixture()
  const first = await page({})
  assert.equal(first.tasks.length,25)
  assert.equal(first.nextTaskOffset,25)
  assert.equal(first.totalTasks,30)
  const last = await page({taskOffset:first.nextTaskOffset})
  assert.deepEqual(last.sessions,first.sessions)
  assert.equal(last.nextTaskOffset,null)
  assert.deepEqual([...first.tasks,...last.tasks].map(t=>t.id),['t31','t30','t28',...Array.from({length:27},(_,i)=>'t'+(27-i))])
  assert.deepEqual(reads,[])
  assert.deepEqual(await call({taskId:last.tasks.at(-1)!.id,workspaceId:'alpha'}),{files:[],status:'completed',taskId:'t1',reply:'answer 1',turn:1,source:{kind:'originalReply',replySeq:1}})
  assert.deepEqual(reads,['a'])
})

test('M09 lookup finds blocked work without a native Session on the first page only, under its project grant',async()=>{
  const {tasks,directory,page,call,reads}=await fixture()
  const blocked={id:'blocked',kind:'dispatch',workspaceId:'alpha',sessionId:'reserved',createdAt:40,title:'未派仓库',
    ticketId:'batch',status:'failed',noSession:true,modelBlocked:true,error:'未找到指定配置'}
  tasks.push(blocked)
  const first=await page({limit:1,workspaceId:'alpha'})
  assert.equal(first.tasks[0].id,'blocked')
  assert.ok(!JSON.stringify(first.tasks).includes('reserved'))
  assert.deepEqual((await page({query:'未派'})).tasks.map(t=>t.id),['blocked'])
  for(const args of [{sessionId:'a'},{offset:1},{workspaceId:'beta'},{query:'other'}])
    assert.ok(!(await page(args)).tasks.some(t=>t.id==='blocked'))
  const lookup={taskId:'blocked',workspaceId:'alpha'}
  assert.deepEqual(await call(lookup),{taskId:'blocked',ticketId:'batch',status:'failed',reply:null,modelBlocked:true,
    note:'未创建接收会话，未发送。未找到指定配置'})
  directory.workspaces.splice(0,1)
  assert.ok(!(await page({})).tasks.some(t=>t.id==='blocked'))
  await assert.rejects(call(lookup),/项目不可用/)
  assert.deepEqual(reads,[])
})

test('kun_sessions keeps task cursors local to the current Session page and rechecks visibility', async()=>{
  const {page,call,directory,reads} = await fixture()
  const first = await page({limit:1})
  assert.equal(first.nextOffset,1)
  assert.equal(first.nextWorkspaceOffset,1)
  assert.equal(first.totalTasks,28)
  assert.deepEqual((await page({limit:1,taskOffset:27})).tasks.map(t=>t.id),['t1'])
  const next = await page({limit:1,offset:first.nextOffset,workspaceOffset:first.nextWorkspaceOffset})
  assert.deepEqual(next.tasks.map(t=>t.id),['t30'])
  assert.equal(next.nextTaskOffset,null)
  assert.deepEqual((await page({limit:1,query:'oldest'})).tasks.map(t=>t.id),['t1'])
  assert.deepEqual((await page({workspaceId:'beta'})).tasks.map(t=>t.id),['t31'])
  for (const taskId of ['t29','t31','t32','t33']) await assert.rejects(call({taskId}),/项目/)
  directory.sessions.shift()
  assert.deepEqual((await page({limit:1,taskOffset:27})).tasks,[])
  await assert.rejects(call({taskId:'t1'}),/项目/)
  assert.deepEqual(reads,[])
})

test('kun_sessions exposes and validates taskOffset independently', async()=>{
  const {tool,page} = await fixture()
  for (const taskOffset of [-1,1.5,'2',null,Number.MAX_SAFE_INTEGER+1]) {
    await assert.rejects(page({taskOffset}),/taskOffset/)
  }
  assert.equal(tool.parameters.properties.taskOffset.type,'integer')
  assert.equal(tool.parameters.properties.taskOffset.minimum,0)
  assert.deepEqual((await page({taskOffset:100})).tasks,[])
})

test('kun_sessions distinguishes a mistaken Session ID and gives the precise project for a visible other-project task',async()=>{
  const {call,reads}=await fixture()
  await assert.rejects(call({taskId:'a'}),/会话 ID/)
  await assert.rejects(call({taskId:'t31'}),/workspaceId=beta.*taskId=t31/)
  await assert.rejects(call({taskId:''}),/tasks\[\].id/)
  await assert.rejects(call({query:42}),/query/)
  assert.deepEqual(reads,[])
})

test('changing the working subject never replaces earlier Kun chat messages or PTC system updates',async()=>{
  const {agent,hooks,signal}=await fixture()
  const messages=[{source:{kind:'user',rpcId:'ask'},content:[{type:'text',text:'new project'}]}]
  const events=[{type:'system/message'},{type:'user/message',data:{source:{kind:'user',rpcId:'old'}}},
    {type:'assistant/message',data:{turn:1,step:1,message:{content:[{type:'text',text:'Earlier work'}]}}},{type:'system/message'},{type:'user/message',data:{source:{kind:'kun-context',form:'expired'}}}]
  const ranges:unknown[]=[]
  Object.assign(agent.session,{
    surface:{nodes:[0,1,2,3,4]},readEvents:async()=>events,
    append:(changes:[string,unknown,{sourceEventSeqs:number[];surfaceOp:{startSeq:number;endSeq:number}}][])=>{
      for(const [, ,{sourceEventSeqs,surfaceOp}] of changes) {
        assert.deepEqual(sourceEventSeqs,agent.session.surface.nodes.slice(surfaceOp.startSeq,surfaceOp.endSeq+1))
        ranges.push(sourceEventSeqs)
      }
    },
  })
  await hooks.get('agent/pre-step')!({agent,signal,step:1,messages},async()=>({kind:'enter',messages}))
  assert.deepEqual(ranges,[])
})


test('clearing only affects the display, and authorized discovery still checks project and ownership',async()=>{
  const {call,page,directory,reads}=await fixture()
  assert.equal((await page({limit:80})).tasks.some(t=>t.id==='t28'),true)
  await assert.rejects(call({taskId:'t28',workspaceId:'beta'}),/workspaceId=alpha/)
  assert.equal(reads.length,0)
  assert.deepEqual(await call({taskId:'t28',workspaceId:'alpha'}),{files:[],taskId:'t28',status:'completed',reply:'answer 28',turn:28,source:{kind:'originalReply',replySeq:28}})
  directory.sessions.shift()
  await assert.rejects(call({taskId:'t28',workspaceId:'alpha'}),/不可见/)
  assert.deepEqual(reads,['a'])
})

test('a visible Session filters receipts without a file or reference tool, and ends all cursors explicitly',async()=>{
  const {page,call,reads,tools}=await fixture()
  assert.equal(tools.has('kun_read_reference'),false)
  const alpha=await page({sessionId:'a',limit:100})
  assert.deepEqual(alpha.sessions.map(x=>x.id),['a'])
  assert.equal(alpha.totalTasks,28)
  assert.match(alpha.readReply!,/kun_sessions\(\{taskId: task.id, workspaceId: task.workspaceId\}\)/)
  assert.deepEqual([alpha.nextOffset,alpha.nextWorkspaceOffset,alpha.nextTaskOffset],[null,null,null])
  for (const sessionId of ['c','missing','kun']) {
    const hidden=await page({sessionId,workspaceId:'alpha'})
    assert.deepEqual(hidden.sessions,[])
    assert.deepEqual(hidden.tasks,[])
    assert.equal(hidden.readReply,undefined)
  }
  const beta=await page({sessionId:'c',workspaceId:'beta'})
  assert.deepEqual(beta.tasks.map(x=>x.id),['t31'])
  await assert.rejects(call({sessionId:'b',taskId:'t1'}),/只传/)
  assert.deepEqual(reads,[])
})

test('explicit cross-project metadata is paged without reading replies, expanding task access, or changing the default',async()=>{
  const {tool,page,call,reads,directory}=await fixture()
  assert.equal(tool.parameters.properties.allWorkspaces.type,'boolean')
  const all=await page({allWorkspaces:true,limit:50})
  assert.deepEqual(all.sessions.map(s=>s.id),['a','b','c'])
  assert.equal(all.totalTasks,30)
  assert.deepEqual(all.tasks.filter(t=>Number(t.id.slice(1))>27).map(t=>t.id),['t31','t30','t28'])
  assert.deepEqual((await page({allWorkspaces:true,query:'beta'})).tasks.map(t=>t.id),['t31'])
  assert.deepEqual((await page({allWorkspaces:true,limit:2,offset:2})).sessions.map(s=>s.id),['c'])
  assert.deepEqual((await page({})).sessions.map(s=>s.id),['a','b','c'])
  for (const other of [{workspaceId:'alpha'},{taskId:'t31'},{diagnostics:true},{allWorkspaces:'yes'}])
    await assert.rejects(call({allWorkspaces:true,...other}),/allWorkspaces|taskId|diagnostics/)
  await assert.rejects(call({taskId:'t31'}),/项目/)
  directory.sessions.pop()
  assert.deepEqual((await page({allWorkspaces:true,query:'beta'})).tasks,[])
  assert.deepEqual(reads,[])
})


test('a cold reply rechecks the nested project and the original turn before returning',async()=>{
  let change:()=>void=()=>{}
  const {workflows,tasks,directory,reads,call,page}=await fixture(()=>change())
  const source=tasks.find(t=>t.id==='t1')!
  Object.assign(source,{kind:'workflow',workflowId:'outer'})
  workflows.push({id:'outer',workspaceId:'alpha',nodes:[
    {workspaceId:'alpha',target:{kind:'subflow',workflow:{id:'nested',workspaceId:'beta',nodes:[]}}},
  ]})
  const original=()=>call({taskId:source.id,workspaceId:'alpha'})
  assert.deepEqual(await original(),{files:[],status:'completed',taskId:'t1',reply:'answer 1',turn:1,source:{kind:'originalReply',replySeq:1}})
  change=()=>{ directory.workspaces.pop() }
  await assert.rejects(original(),/关联项目已不可访问/)
  assert.equal((await page({query:'oldest'})).totalTasks,0)
  await assert.rejects(original(),/不可见/)
  assert.deepEqual(reads,['a','a'])
  directory.workspaces.push({id:'beta',name:'beta'})
  change=()=>{ Object.assign(source,{turn:27}) }
  await assert.rejects(original(),/回执已变化/)
  change=()=>{}
  Object.assign(source,{turn:1})
  assert.deepEqual(await original(),{files:[],status:'completed',taskId:'t1',reply:'answer 1',turn:1,source:{kind:'originalReply',replySeq:1}})
})

test('a one-off request stays ahead of a matching saved preference without erasing it',async()=>{
  const record={id:'4fe41287-a0af-46ed-b8d7-70577338dc5a',version:1,scope:'global',title:'JavaScript',
    condition:'代码示例',body:'字符串默认使用单引号',updatedAt:Date.now()}
  const original=structuredClone(record)
  const {agent,hooks,signal,reads}=await fixture(undefined,()=>[{record,uses:1,lastUsed:Date.now()}])
  for(const text of ['JavaScript 示例这次用双引号','Write a JavaScript example','列出会话']) {
    const messages=[{source:{kind:'user',rpcId:'ask'},content:[{type:'text',text}]}]
    const decision=await hooks.get('agent/pre-step')!({agent,signal,step:1,messages},async()=>({kind:'enter',messages})) as
      {messages:{source:{kind:string};content:{text:string}[]}[]}
    const context=decision.messages.filter(m=>m.source.kind==='kun-context').flatMap(m=>m.content.map(b=>b.text)).join(' ')
    assert.equal(context.includes(record.body),text.includes('JavaScript'))
    assert.equal(context.includes('以本次明确要求为准'),text.includes('JavaScript'))
    assert.equal(decision.messages.at(-1),messages[0])
  }
  assert.deepEqual(record,original)
  assert.deepEqual(reads,[])
})

test('empty directory results explain the searched fields, scope and combined terms without exposing the query',async()=>{
  const {call,reads}=await fixture()
  for(const allWorkspaces of [true,false]){
    const result=await call({query:'unseen sensitive',allWorkspaces,...(!allWorkspaces && {workspaceId:'alpha'})}) as {total:number;hint:string}
    assert.equal(result.total,0)
    assert.match(result.hint,allWorkspaces?/所有可见项目/u:/所选项目/u)
    assert.match(result.hint,/任一.*无需重复/u)
    assert.doesNotMatch(result.hint,/unseen|sensitive/u)
  }
  assert.deepEqual(reads,[])
})

test('numbering guidance only accompanies reference inputs, stays out of the user message and opens nothing',async()=>{
  for(const mode of ['native','locked','history','both','file','body-only','plain','summary']){
    const {agent,hooks,signal,tasks,reads}=await fixture()
    const task=tasks.find(t=>t.id==='ask')!
    const uri='@[说明](dsh-session:session-example)'
    const text=mode==='native'||mode==='both' ? uri+' 查差异' : '查差异'
    const locked=mode==='locked'||mode==='both'
    const history=mode==='history'||mode==='summary'
    Object.assign(task,{userLength:text.length,historySummary:mode==='summary',
      references:mode==='file'?[[0,1]]:undefined,
      citations:locked?[{kind:'session',seq:2345}]:history?[{kind:'history'}]:[]})
    const direct={source:{kind:'user',rpcId:'ask'},content:[{type:'text',text},
      ...(mode==='body-only'||mode==='summary'?[{type:'text',text:uri}]:[])]}
    const messages=[direct]
    const before=structuredClone(messages)
    const result=await hooks.get('agent/pre-step')!({agent,signal,step:1,messages},async()=>({kind:'enter',messages})) as
      {messages:{source:{kind:string};content:{text:string}[]}[]}
    assert.deepEqual(messages,before)
    const context=result.messages.filter(m=>m.source.kind==='kun-context').flatMap(m=>m.content.map(b=>b.text)).join(' ')
    assert.equal(context.includes('快照边界'),mode==='native'||mode==='both',mode)
    assert.equal(context.includes('锁定引用的回复号'),locked,mode)
    assert.equal(context.includes('转述所在'),mode==='history',mode)
    assert.doesNotMatch(context,/2345/)
    assert.equal(result.messages.at(-1)?.content[0]?.text,text)
    assert.deepEqual(reads,[])
  }
})

test('an expiring status snapshot gets a turn-local reminder without guessing intent, triggering tools or replaying data',async()=>{
  for(const mode of ['ptc','direct','other-tool','older','new-project','unmatched']) {
    const {agent,hooks,signal,tasks,reads}=await fixture()
    tasks.push({id:'previous',sessionId:'kun',kind:'chat',workspaceId:mode==='new-project'?'beta':'alpha'})
    const previous={type:'user/message',data:{source:{kind:'user',rpcId:'previous'}}}
    const tool=mode==='direct'?'kun_status':'run_code'
    const history=[
      previous,
      {type:'assistant/message',data:{turn:4,step:1,message:{content:[{type:'tool-call',name:tool}]}}},
      {type:'tool/call',data:{turn:4,step:1,callId:'call',name:tool}},
      {type:'tool/ptc-dispatch',data:{rootCallId:mode==='unmatched'?'other':'call',name:mode==='other-tool'?'kun_sessions':'kun_status'}},
      {type:'tool/result',data:{turn:4,step:1,message:{content:[{type:'text',text:'private session data'}]}}},
      {type:'assistant/message',data:{turn:4,step:2,message:{content:[{type:'text',text:'previous number'}]}}},
    ]
    if (mode==='older') history.push(previous)
    const removed:number[][]=[]
    Object.assign(agent.session,{
      surface:{nodes:[0,1,4,5,...(mode==='older'?[6]:[])]},readEvents:async()=>history,
      append:(updates:[string,unknown,{sourceEventSeqs:number[]}][])=>removed.push(...updates.map(row=>row[2].sourceEventSeqs)),
    })
    const messages=[{source:{kind:'user',rpcId:'ask'},content:[{type:'text',text:'Can you check again?'}]}]
    const decision=await hooks.get('agent/pre-step')!({agent,signal,step:1,messages},async()=>({kind:'enter',messages})) as
      {messages:{source:{kind:string};content:{text:string}[]}[]}
    assert.equal(decision.messages.at(-1),messages[0])
    const context=decision.messages.filter(m=>m.source.kind==='kun-context').flatMap(m=>m.content.map(b=>b.text)).join(' ')
    assert.equal(context.includes('本轮 kun_status'),['ptc','direct','new-project'].includes(mode),mode)
    assert.doesNotMatch(context,/private session data|previous number/)
    if(mode==='ptc' || mode==='direct') {
      assert.match(context,/历史核对/)
      assert.deepEqual(removed,[[1,4]])
    }
    assert.deepEqual(reads,[])
  }
})

test('retire only completed status answers on the model surface and read the original by its live marker',async()=>{
  for(const mode of ['ptc','direct','mixed','incomplete','ambiguous','unpaired','missing','followup','same-turn','cross-project','pruned']){
    const {agent,hooks,signal,tasks,call,directory,workflows}=await fixture()
    const ptc=mode!=='direct',name=ptc?'run_code':'kun_status'
    const snapshot=[{type:'text',text:JSON.stringify({items:[{id:'c',workspaceId:'beta',lastReceipt:{id:'t31'}}],totals:{waiting:1}})}]
    const first={type:'user/message',data:{source:{kind:'user',rpcId:'previous'},content:[{type:'text',text:'Review the current state'}]}}
    const prior={id:'previous',sessionId:'kun',kind:'chat',workspaceId:undefined as string|undefined,status:mode==='incomplete'?'running':'completed',
      messageSeq:1,turn:4,evidence:{files:[],exits:[],replySeq:7,endSeq:8,ambiguous:mode==='ambiguous'}}
    tasks.push(prior)
    const leaf={rootCallId:mode==='unpaired'?'another':'call',subCallId:'leaf',name:'kun_status',arguments:{filter:'all'}}
    const history:any[]=[
      {type:'turn/start',data:{turn:4}},first,
      {type:'assistant/message',data:{turn:4,step:1,message:{content:[{type:'tool-call',name}]}}},
      {type:'tool/call',data:{turn:4,step:1,callId:'call',name,arguments:'{}'}},
      ptc?{type:'tool/ptc-dispatch-start',data:leaf}:{type:'idle'},
      ptc?{type:'tool/ptc-dispatch',data:{...leaf,name:mode==='mixed'?'kun_sessions':'kun_status',content:snapshot}}:{type:'idle'},
      {type:'tool/result',sourceEventSeqs:mode==='missing'?[]:[3],data:{turn:4,step:1,message:{toolCallId:'call',content:snapshot}}},
      {type:'assistant/message',data:{turn:4,step:2,message:{content:[{type:'reasoning'},{type:'text',text:'Answer from then'}]}}},
      {type:'turn/end',data:{turn:4,reason:{kind:'completed'}}},
    ].map((e,seq)=>({...e,seq,surfaceOp:'append'}))
    const nodes=mode==='pruned'?[2,6,7]:[1,2,6,7]
    Object.assign(agent.session,{
      surface:{nodes},readEvents:async()=>history,
      append:(updates:[string,unknown,{sourceEventSeqs:number[]}][])=>{
        for(const [type,data,{sourceEventSeqs}] of updates){
          const start=nodes.indexOf(sourceEventSeqs[0])
          assert.ok(start>=0)
          assert.deepEqual(nodes.splice(start,sourceEventSeqs.length,history.length),sourceEventSeqs)
          history.push({type,data,sourceEventSeqs,seq:history.length})
        }
      },
    })
    const messages=[{source:{kind:'user',rpcId:mode==='same-turn'?'previous':'ask'},content:[{type:'text',text:'Follow up'}]}]
    const enter=(messages:unknown[])=>hooks.get('agent/pre-step')!({agent,signal,step:1,messages},async()=>({kind:'enter',messages}))
    await assert.rejects(call({taskId:'previous'}),/未找到/)
    await enter(mode==='followup'?[]:messages)
    const eligible=['ptc','direct','cross-project','pruned'].includes(mode)
    assert.equal(nodes.includes(1),!eligible,mode)
    assert.equal(nodes.includes(7),!eligible,mode)
    assert.equal(history[1].data.content[0].text,'Review the current state')
    assert.equal(history[7].data.message.content[1].text,'Answer from then')
    if(!eligible) continue
    if(mode==='pruned'){
      assert.ok(!nodes.some(n=>history[n].data.content?.[0].text.includes('Review the current state')))
    }else{
      const question=history[nodes[0]]
      assert.deepEqual(question.sourceEventSeqs,[1])
      assert.deepEqual(question.data.source,{kind:'kun-context',form:'expired'})
      assert.match(question.data.content[0].text,/历史提问，已答复.*"Review the current state"/)
    }
    const marker=history[nodes.at(-1)!]
    assert.equal(marker.data.source.requestId,'previous')
    assert.deepEqual(marker.sourceEventSeqs,[7])
    assert.doesNotMatch(marker.data.content[0].text,/Answer from then|beta|现状须查/)
    const size=history.length
    await enter(messages)
    assert.equal(history.length,size)
    const result=await call({taskId:'previous'}) as {reply:string;source:{kind:string}}
    assert.equal(result.reply,'Answer from then')
    assert.equal(result.source.kind,'pastStatus')
    assert.doesNotMatch(JSON.stringify(result),/reasoning|filter|workspaceId/)
    if(mode==='cross-project'){
      prior.workspaceId='beta'
      await assert.rejects(call({taskId:'previous'}),/未找到/)
    }else{
      Object.assign(tasks.find(t=>t.id==='t31')!,{workflowId:'graph'})
      workflows.push({id:'graph',workspaceId:'beta',nodes:[{workspaceId:'other',target:{kind:'new'}}]})
      await assert.rejects(call({taskId:'previous'}),/未找到/)
      directory.workspaces.push({id:'other',name:'Third'})
      assert.equal((await call({taskId:'previous'}) as {reply:string}).reply,result.reply)
      directory.sessions.pop()
      await assert.rejects(call({taskId:'previous'}),/未找到/)
      directory.sessions.push({id:'c',workspaceId:'beta',title:'renamed'})
      nodes.pop()
      await assert.rejects(call({taskId:'previous'}),/未找到/)
    }
  }
})
