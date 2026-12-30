// Fresh Web Host only. SIGKILL is restricted to the exact disposable DSH
// child. To exercise missed writes we edit Kun's fixture DB while that child
// is gone. Native Session events are never edited.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { environment, sha, until } from './native-harness.mjs'
import { next, text, call } from './requests-provider.mjs'

const [archive,out]=process.argv.slice(2)
const calls=[], gates=new Map()
function hold(name) {
  const barrier=Promise.withResolvers()
  gates.set(name,barrier)
  return barrier
}
async function reply(body) {
  const messages=body.messages??[]
  const source=messages.findLast(m=>m.role==='user' && /PROBE_[A-Z]+/.test(text(m.content)))
  const prompt=text(source?.content)
  const name=prompt.match(/PROBE_([A-Z]+)/)?.[1]??'OTHER'
  const gate=gates.get(name)
  calls.push(name)
  if (gate && !gate.started) {
    gate.started=true
    await gate.promise
  }
  if (name==='APPROVAL') return next(body)
  if (name==='COORD' && !messages.slice(messages.lastIndexOf(source)+1).some(m=>m.role==='tool'))
    return call('kun_dispatch',{sessionId:receiver,workspaceId,title:'复核预算',text:'PROBE_RECEIVER 复核预算。'})
  if (name==='EXCEPTION') return {content:'不同材料里的单位不同，还应由委托方确定口径。'}
  return {content:'核算记录 '+name+'，金额 120 元。'}
}
const E=await environment({archive,out,language:'zh',reply})
const {proof,check}=E
const time=Date.now()
let chatId,workspaceId,stage,receiver
const query=id=>E.kun('check',{id})
const task=id=>E.kun('record',{id})
const wait=(label,predicate,timeout=60000)=>until(label,async()=>predicate(await E.snapshot()),timeout)
const action=operation=>E.kun('workflow',{operation})
const message=tag=>({id:randomUUID(),chatId,mode:'queue',text:'PROBE_'+tag+' 核算预算。'})
const submit=message=>E.kun('send',{message})
const count=name=>calls.filter(c=>c===name).length
const start=async()=>{
  await E.start()
  await E.kun('index',{enabled:false})
  const s=await E.snapshot()
  chatId??=s.active
  assert.equal(s.active,chatId)
}
const admissions=async id=>{
  const t=await task(id)
  const record=await E.events(t.sessionId)
  const user=record.filter(e=>e.type==='user/message')
  const rows=user.filter(e=>e.data.source.rpcId===id)
  return {request:id,sessionId:t.sessionId,status:t.status,acceptedSeq:t.acceptedSeq,
    messages:rows.map(e=>e.seq),resumes:user.filter(e=>e.data.source.kind==='session-auto-resume').map(e=>e.seq),
    outcomes:record.filter(e=>e.type==='turn/end').map(e=>e.data.reason.kind),reply:t.evidence?.replySeq}
}
const node=(id,tag,sessionId,expect='reply',x=0)=>({
  id,x,y:120,workspaceId,title:tag,prompt:'PROBE_'+tag+' 核对预算。'+(tag==='APPROVAL'?'KUN_FIXTURE_APPROVAL':''),
  target:sessionId?{kind:'existing',sessionId}:{kind:'new'},expect,delivery:false,
})
const launch=async(name,nodes,edges=[])=>{
  const id=randomUUID()
  const definition={id,name,type:'create',workspaceId,initial:{chatId,nodes,edges}}
  const graph=(await action(definition)).workflows.find(w=>w.id===id)
  const run=(await action({type:'start',workflowId:id,base:JSON.stringify(graph)})).runs.find(r=>r.workflowId===id)
  return {workflowId:id,runId:run.id}
}
const edge=(from,to)=>({id:from+'-'+to,from,to,condition:'success',transfer:['reply']})
const run=(state,key)=>state.flows.runs.find(r=>r.id===key.runId)
const match=(state,key,nodeId)=>state.tasks.find(t=>t.ticketId===key.runId && t.nodeId===nodeId)
const complete=(key,nodeId)=>wait(nodeId+' 正常交付',s=>{
  const row=match(s,key,nodeId)
  return row?.status==='completed' && row
})
async function crash() {
  const pid=E.pid
  assert.ok(Number.isInteger(pid) && pid>1 && E.profile.startsWith(E.root+'/'))
  process.kill(pid,'SIGKILL')
  await E.reset()
  assert.equal(E.pid,undefined)
}
function withStore(callback) {
  assert.equal(E.pid,undefined)
  const db=new DatabaseSync(join(E.profile,'kun','kun.sqlite'),{readOnly:false})
  try {
    const state=JSON.parse(db.prepare('SELECT data FROM state WHERE id=1').get().data)
    callback(state)
    db.prepare('UPDATE state SET data=? WHERE id=1').run(JSON.stringify(state))
  } finally { db.close() }
}
const step=name=>{stage=name;console.log('→',name)}

try {
  step('同一次提交、并发重试与真实完成')
  await start()
  workspaceId=await E.makeProject()
  const done=message('DONE')
  const pair=await Promise.all([submit(done),submit(done)])
  assert.ok(pair.every(r=>r.id===done.id))
  const finished=await wait('完整原生回执',s=>s.tasks.find(t=>t.id===done.id && t.status==='completed'))
  const receipt=await admissions(done.id)
  assert.equal(receipt.messages.length,1)
  assert.equal(count('DONE'),1)
  check('同请求并发提交，原生只接收一次',{receipt,requests:count('DONE')})

  step('主会话忙碌时推进、例外与授权')
  const busy=hold('BUSY')
  const main = message('BUSY')
  await submit(main)
  await until('主对话保持活动',()=>busy.started)
  const approval=await E.create(workspaceId,'审批方')
  const active=await launch('预算独立协作',[
    node('base','BASE'),node('review','EXCEPTION',undefined,'review',380),
    node('later','LATER',undefined,'reply',770),node('permission','APPROVAL',approval,'reply',1140),
    node('next','HANDOFF',undefined,'reply',1500),
  ],[edge('base','review'),edge('review','later'),edge('base','next')])
  const downstream=await complete(active,'next')
  const exception=await wait('语义分歧待核对',s=>run(s,active).attempts.find(a=>a.nodeId==='review' && a.status==='finished'))
  const native=()=>E.api('session/state',{sessionId:approval})
  await until('新增权限由宿主询问',async()=> (await native()).pendingInput.includes('approval'))
  const paused=await E.snapshot()
  assert.equal(paused.tasks.find(t=>t.id===main.id).status,'running')
  assert.ok(!match(paused,active,'later'))
  assert.equal(count('BUSY'),1)
  const pending=match(paused,active,'permission')
  assert.equal((await E.events(approval)).filter(e=>e.type==='approval/decided').length,0)
  check('T05 主会话运行中，直接交接完成，分歧保留，新增权限仍待审批',{
    downstream:await admissions(downstream.id),exception:exception.result?.summary,additionalMainCalls:count('BUSY')-1,
    pending:await admissions(pending.id),newAction:count('LATER')})
  busy.resolve()
  await wait('主会话完成',s=>s.tasks.find(t=>t.id===main.id && t.status==='completed'))

  step('暂停后接收在途结果，未发节点不启动')
  const barrier=hold('FIRST')
  const deferred=await launch('暂停恢复',[node('first','FIRST'),node('second','SECOND',undefined,'reply',460)],[edge('first','second')])
  await until('暂停时已开工',()=>barrier.started)
  await action({type:'pause',...deferred})
  barrier.resolve()
  const first=await complete(deferred,'first')
  assert.equal(count('SECOND'),0)
  const cut=hold('CUT')
  const interrupted=await launch('中断保留',[node('cut','CUT')])
  await until('中断前已到模型',()=>cut.started)
  const cutTask=await wait('中断前已接收',s=>match(s,interrupted,'cut'))
  const beforeCut=await admissions(cutTask.id)
  assert.equal(beforeCut.messages.length,1)
  const beforeApproval=await E.events(approval)
  assert.ok(beforeApproval.some(e=>e.type==='approval/asked'))
  await crash()
  cut.resolve()

  step('模拟 Kun 写入窗口，保留 DSH 原生事实')
  const unknown=message('MISSING')
  withStore(state=>{
    const previous=state.tasks.find(t=>t.id===done.id)
    for (const field of ['acceptedSeq','messageSeq','messageId','endedAt','evidence','turn']) delete previous[field]
    Object.assign(previous,{status:'sending',unconfirmed:true})
    state.tasks.push({id:unknown.id,chatId,sessionId:chatId,title:unknown.text,status:'sending',kind:'chat',
      createdAt:Date.now(),unconfirmed:true,requested:'queue',digest:sha(JSON.stringify(unknown)),
      intentKey:sha(JSON.stringify([chatId,null,null,unknown.text,[],0,null]))})
  })
  await start()
  const recovered=await query(done.id)
  assert.equal(recovered.status,'completed')
  assert.equal(recovered.acceptedSeq,finished.acceptedSeq)
  assert.equal((await submit(done)).status,'completed')
  assert.equal(count('DONE'),1)
  const missing=await query(unknown.id)
  assert.equal(missing.status,'unknown')
  assert.ok(missing.unconfirmed)
  assert.equal((await submit(unknown)).status,'unknown')
  await assert.rejects(submit({...unknown,id:randomUUID()}),/相同委托仍待核对/)
  assert.equal(count('MISSING'),0)
  check('T11 原生记录补回丢失的接收信息，完全未明的意图不重发',{
    simulation:'停机时仅修改该测试的 Kun 数据库，删除一条任务的本地确认并加入一个未投递意图',
    recovered:await admissions(done.id),missing:await admissions(unknown.id),originalRequests:count('DONE'),unconfirmedRequests:count('MISSING')})
  const afterCut=await query(cutTask.id)
  const approvalState=await native()
  const review=await E.events(approval)
  const approved=review.filter(e=>e.type==='approval/decided' && e.data.outcome==='allowed-once')
  assert.equal(approved.length,0)
  assert.equal(approvalState.pendingInput.includes('approval'),false)
  assert.equal(count('APPROVAL'),1)
  assert.equal((await admissions(pending.id)).messages.length,1)
  assert.equal((await admissions(cutTask.id)).messages.length,1)
  assert.equal(afterCut.status,'unknown')
  assert.equal(count('CUT'),1)
  check('T11 自动恢复未启用，中断不另投，待审批不代批',{beforeCut,afterCut:await admissions(cutTask.id),
    permission:await admissions(pending.id),permissionRequests:count('APPROVAL'),authorized:approved.length})
  assert.equal(run(await E.snapshot(),deferred).status,'paused')
  assert.equal(count('SECOND'),0)
  await action({type:'resume',...deferred})
  const second=await complete(deferred,'second')
  assert.equal(count('FIRST'),1)
  assert.equal(count('SECOND'),1)
  check('T10/11 暂停期间接回第一步，重启后用户恢复才执行第二步',{
    first:await admissions(first.id),second:await admissions(second.id),requests:[count('FIRST'),count('SECOND')]})

  step('启用 DSH 可选的 session-auto-resume 后中断')
  await E.reset()
  await appendFile(E.cfg,'- insert:\n    - id: session-auto-resume\n      name: "@deepseek-ai/dsh-session-auto-resume"\n      config:\n        policy: resume\n        unsettledPolicy: resume\n        settleMs: 0\n')
  await start()
  const restart=hold('RESTART')
  receiver=await E.create(workspaceId,'恢复后复核者')
  const coordinator=hold('COORD')
  const coordination={...message('COORD'),text:'PROBE_COORD 交给恢复后复核者复核预算。',confirmedReceipts:[unknown.id]}
  await submit(coordination)
  await until('Kun 原消息已接收',()=>coordinator.started,50000)
  const continuation=await launch('原生续接',[node('original','RESTART'),node('follow','FOLLOW',undefined,'reply',420)],[edge('original','follow')])
  await until('原生续接前已开工',()=>restart.started,50000)
  const original=await wait('收取原始序号',s=>match(s,continuation,'original'))
  const prior=await admissions(original.id)
  assert.equal(prior.messages.length,1)
  await crash()
  restart.resolve()
  coordinator.resolve()
  await start()
  await complete(continuation,'original')
  const last=await complete(continuation,'follow')
  const later=await admissions(original.id)
  assert.deepEqual(later.messages,prior.messages)
  assert.equal(later.resumes.length,1)
  assert.deepEqual((await task(original.id)).evidence.resumes,later.resumes)
  assert.equal(count('FOLLOW'),1)
  assert.equal(count('DONE'),1)
  assert.equal(count('FIRST'),1)
  assert.equal(count('SECOND'),1)
  check('T11 宿主按自身设置续接一次，原委托和下游各只接收一次',{
    prior,later,downstream:await admissions(last.id),originalCalls:count('RESTART'),
    completedPriorCalls:count('DONE'),mechanism:'DSH session-auto-resume, policy resume, unsettledPolicy resume'})
  const received=await wait('恢复 Kun 调度的接收者',s=>s.tasks.find(t=>t.originId===coordination.id && t.sessionId===receiver && t.status==='completed'))
  const resumedMain=await admissions(coordination.id)
  assert.equal(resumedMain.messages.length,1)
  assert.equal(resumedMain.resumes.length,1)
  assert.equal(count('RECEIVER'),1)
  check('T11 恢复中的 Kun 从原消息继续调度，只提交一份原授权委托',{resumedMain,received:await admissions(received.id)})
  proof.result='PASS'
} catch(error) {
  proof.result='FAIL'
  proof.failure={stage,message:E.safe(error.message).slice(0,600),diagnostics:E.debug()}
  console.log(JSON.stringify(proof.failure))
  if (E.pid) {
    const snap=await E.snapshot().catch(()=>undefined)
    if (snap?.active) {
      const events=await E.events(snap.active).catch(()=>[])
      proof.lastNativeEvents=events.slice(-18).map(e=>({seq:e.seq,type:e.type,source:e.data.source?.kind,
        name:e.data.name,error:e.data.message?.isError,
        detail:e.type==='tool/result' && e.data.message.isError?E.safe(text(e.data.message.content)).slice(0,180):undefined}))
    }
    proof.lastTasks=snap?.tasks.map(({id,sessionId,kind,status,acceptedSeq,messageSeq,evidence})=>({
      id,sessionId,kind,status,acceptedSeq,messageSeq,reason:evidence?.reason,resumes:evidence?.resumes}))
  }
  process.exitCode=1
} finally {
  for(const barrier of gates.values()) barrier.resolve()
  proof.ms=Date.now()-time
  proof.calls=calls
  proof.requests=E.requests
  await E.finish()
  await E.save('recovery-web')
}
