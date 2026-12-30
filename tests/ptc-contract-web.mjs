// H02. A loopback provider emits native run_code programs. Check the actual
// installation, SDK presented on each turn, DSH dispatch events and plugin
// state independently. No direct HTTP calls to Kun can substitute for a tool.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {environment,until} from './native-harness.mjs'
import {call,text} from './requests-provider.mjs'
const [archive,out]=process.argv.slice(2)
const actions=new Map(),ordinary=[]
const names=['kun_dispatch','kun_sessions','kun_author_workflow','kun_tasks']
const prefix='PTCCONTRACT_'
function reply({messages,tools}) {
  const i=messages.findLastIndex(m=>m.role==='user' && text(m.content).includes(prefix))
  const tag=text(messages[i]?.content).split(prefix)[1]?.match(/^[A-Z]+/)?.[0]
  const act=actions.get(tag)
  const runCode=tools.some(t=>t.function.name==='run_code')
  const sdk=messages.filter(m=>m.role==='system').map(m=>text(m.content)).join('\n')
  if (!act) {
    // DSH can append a separate contextual user message after the request.
    // The fixture must read the latest actual synthetic order in this turn.
    const prompt=text(messages.findLast(m=>m.role==='user' && /H9[12]/.test(text(m.content)))?.content)
    ordinary.push({runCode,exposed:names.filter(n=>sdk.includes('tools.'+n+':')),usesEditedValue:prompt.includes('修改后'),
      visible:messages.some(m=>m.role==='user' && text(m.content).includes('修改后'))})
    return {content:prompt.includes('修改后')?'复核凭据 H92 已查。':'初查凭据 H91 已收。'}
  }
  const index=messages.slice(i+1).filter(m=>m.role==='tool').length
  if(!index){
    act.runCode=runCode
    act.typed=names.filter(n=>sdk.includes('tools.'+n+': (args: {'))
    act.root=tools.map(t=>t.function.name)
  }
  const entry=act.calls[index]
  if (!entry) return {content:'处理结果已登记。'}
  return call('run_code',{code:'inspect(await tools.'+entry[0]+'('+JSON.stringify(entry[1])+'))',description:'核对这一项的原生凭据及回执'})
}
const E=await environment({archive,out,preset:'ptc',language:'zh',reply})
const {proof,check}=E
let phase,chatId,workspaceId
const begin=Date.now()
proof.turns=[]
const settled=async id=>until('收集已完成原生回合',async()=>{
  const task=(await E.snapshot()).tasks.find(t=>t.id===id)
  if(task && ['failed','cancelled'].includes(task.status)) throw Error('会话未正常结束 '+task.status)
  return task?.status==='completed' && task
},60000)
async function ask(tag,calls) {
  phase=tag
  const act={calls}
  actions.set(tag,act)
  const id=randomUUID()
  await E.kun('send',{message:{id,chatId,text:prefix+tag+' 按本次给定的合成票据范围办理。',mode:'queue'}})
  const task=await settled(id)
  const events=(await E.events(chatId)).filter(e=>e.seq>task.messageSeq && e.seq<=task.evidence.endSeq)
  const nested=events.filter(e=>e.type==='tool/ptc-dispatch')
  const observed=nested.map(e=>({name:e.data.name,seq:e.seq,error:!!e.data.isError,
    via:events.find(x=>x.type==='tool/call' && x.data.callId===e.data.rootCallId)?.data.name,
    ...(e.data.isError && {reason:E.safe(text(e.data.content)).slice(0,220)})}))
  proof.turns.push({id,tag,turn:task.turn,seq:task.messageSeq,root:act.root,typed:act.typed,observed})
  assert.ok(act.runCode)
  assert.deepEqual(act.typed,names)
  assert.ok(!act.root.some(n=>n.startsWith('kun_')))
  assert.deepEqual(observed.map(r=>[r.name,r.error,r.via]),calls.map(([name,,error])=>[name,!!error,'run_code']))
  const replies=nested.map(e=>text(e.data.content))
  calls.forEach(([,,error],i)=>{if(error) assert.match(replies[i],error)})
  return replies
}
const author='kun_author_workflow',tasks='kun_tasks',dispatch='kun_dispatch',sessions='kun_sessions'
try {
  await E.start()
  await E.kun('index',{enabled:false})
  const empty=join(E.root,'empty')
  await mkdir(empty)
  workspaceId=await E.makeProject(empty)
  const before=await E.snapshot()
  chatId=proof.chatId=before.active
  proof.workspaceId=workspaceId
  const invalid=await ask('INVALID',[
    [tasks,{action:'list'}],[sessions,{workspaceId}],
    [dispatch,{text:'不应发送',workspaceId,recipient:'absent'},/sessionId/],
    [author,{name:'不应写入',workspaceId,nodes:[],start:true},/节点|任务|至少|nodes/],
    [sessions,{limit:0},/limit/],
    [tasks,{action:'start',workflowId:'nonexistent'},/工作流|workflowId/],
  ])
  assert.ok(invalid[0].includes('kun_author_workflow') && invalid[1].includes(workspaceId))
  const clean=await E.snapshot()
  assert.equal(clean.flows.workflows.length,0)
  assert.equal(clean.flows.runs.length,0)
  assert.equal(clean.sessions.length,before.sessions.length)
  assert.equal(clean.tasks.filter(t=>t.kind==='dispatch').length,0)
  check('H02 空项目工具可见，错误字段与越界参数给出原因，未建图、未投递')
  const args={workspaceId,actionId:'direct-once',text:'初查凭据 H91。'}
  const receipts=await ask('DIRECT',[[dispatch,args],[dispatch,args]])
  const deliveries=(await E.snapshot()).tasks.filter(t=>t.kind==='dispatch')
  assert.equal(deliveries.length,1)
  const item=await settled(deliveries[0].id)
  assert.ok(receipts.every(s=>s.includes(item.id)))
  const direct=await ask('LOOKUP',[[tasks,{action:'inspect',taskId:item.id,waitMs:1000}],[sessions,{workspaceId,taskId:item.id}]])
  assert.ok(direct.every(r=>r.includes('初查凭据 H91 已收')))
  check('H02 直派两次调用只有一份接收，任务查询与原答相符',{id:item.id,accepted:item.acceptedSeq,reply:item.evidence.replySeq})
  const definition={name:'票据复核',workspaceId,nodes:[{id:'verify',title:'复核',prompt:'初查凭据 H91。',delivery:true}]}
  await ask('DRAFT',[[author,definition]])
  const [graph]=(await E.snapshot()).flows.workflows
  const changed={...definition,workflowId:graph.id,nodes:[{...definition.nodes[0],id:graph.nodes[0].id,prompt:'修改后只查 H92。'}]}
  await ask('EDIT',[[author,{...changed,createNew:true},/workflowId|另建/],[author,changed]])
  const edited=await E.snapshot()
  assert.equal(edited.flows.workflows.length,1)
  assert.equal(edited.flows.runs.length,0)
  const [next]=edited.flows.workflows
  assert.equal(next.id,graph.id)
  assert.equal(next.nodes[0].id,graph.nodes[0].id)
  assert.equal(next.nodes[0].prompt,changed.nodes[0].prompt)
  assert.ok(next.version>graph.version)
  check('H02 保存后原图改版，冲突参数未另建，草稿没有执行',{workflowId:graph.id,versions:[graph.version,next.version]})
  await E.reset()
  await E.start()
  assert.equal((await E.snapshot()).active,chatId)
  const start={action:'start',workflowId:graph.id,version:next.version}
  const launched=await ask('RUN',[[tasks,{action:'list'}],[tasks,start],[tasks,start]])
  const [run]=(await E.snapshot()).flows.runs
  assert.ok(launched[0].includes(graph.id))
  assert.ok(launched.slice(1).every(s=>s.includes(run.id)))
  const [view]=await ask('WAIT',[[tasks,{action:'inspect',runId:run.id,waitMs:10000}]])
  const last=await E.snapshot()
  assert.equal(last.flows.runs.length,1)
  const attempts=last.flows.runs[0].attempts
  assert.equal(attempts.length,1)
  assert.equal(attempts[0].status,'passed')
  const [record]=await ask('ORIGINAL',[[sessions,{workspaceId,taskId:attempts[0].id}]])
  const inputs=(await E.events(attempts[0].sessionId)).filter(e=>e.type==='user/message' && e.data.source.kind==='user')
  proof.retrieval={run:run.id,successfulAttempt:attempts[0].id,ordinary,view:E.safe(view).slice(0,380),
    original:E.safe(record).slice(0,360),input:inputs.map(e=>E.safe(text(e.data.content)).slice(0,250))}
  assert.ok(view.includes(run.id),'等待回执没有对应的运行标识')
  assert.ok(record.includes('复核凭据 H92 已查'),'原答没有修改后的票据')
  assert.ok(inputs.length===1 && text(inputs[0].data.content).includes('修改后只查 H92'))
  assert.ok(!text(inputs[0].data.content).includes('H91'))
  check('H02 重启后工具仍注册，重复启动同一运行，等待和取件对应修改后的唯一原答',{runId:run.id,attemptId:attempts[0].id})
  assert.equal(ordinary.length,2)
  assert.ok(ordinary.every(t=>t.runCode && !t.exposed.length))
  for (const row of [item,attempts[0]]) {
    const inputs=(await E.events(row.sessionId)).filter(e=>e.type==='user/message' && e.data.source.kind==='user')
    assert.equal(inputs.length,1)
  }
  check('H02 两位普通执行者仅接收一次，保留原生 PTC，不注入 Kun 调度工具',{ordinary})
  assert.deepEqual(proof.errors,[])
  proof.result='PASS'
}catch(e){
  proof.result='FAIL'
  proof.failure={phase,detail:E.safe(e.message).slice(0,500),line:e.stack.match(/ptc-contract-web.mjs:\d+/)?.[0]}
  console.error(proof.failure)
  process.exitCode=1
}finally{
  proof.controlledRequests=E.requests
  proof.ms=Date.now()-begin
  await E.finish()
  await E.save('ptc-contract-web')
}
