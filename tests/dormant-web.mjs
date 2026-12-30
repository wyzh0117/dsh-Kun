// A real Host timer must still deliver to an ordinary Session when the
// authorized Kun consumer is absent. Never redeploy or run a timer by hand.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as pause } from 'node:timers/promises'
import { environment, sha, until } from './native-harness.mjs'
import { text } from './requests-provider.mjs'

const [archive,out]=process.argv.slice(2)
const worker='H01_WORK_'+randomUUID()
let workers=0
const app=await environment({archive,out,initial:false,reply:body=>{
  const user=body.messages.filter(m=>m.role==='user').map(m=>text(m.content)).join('\n')
  if (user.includes(worker)) workers++
  return {content:'本次合成盘点已完成。'}
}})
const {proof,api,kun,check}=app
const started=Date.now()
const plans=[]
const catalog=()=>app.rpc('schedule/catalog')
const automation=request=>kun('automation',{request})
const state=()=>{
  const db=new DatabaseSync(join(app.profile,'kun','kun.sqlite'),{readOnly:true})
  try {
    const {data}=db.prepare('SELECT data FROM state WHERE id=1').get()
    const {automation,flows,tasks}=JSON.parse(data)
    return {digest:sha(data),bindings:automation.bindings.map(b=>b.scheduleId),receipts:automation.receipts.length,
      runs:flows.runs.length,workers:tasks.filter(t=>t.kind==='workflow').length}
  } finally { db.close() }
}
let stage='安装与授权'
async function delivered(plan) {
  const record=await until(stage+' · 原生投递',async()=>{
    const task=(await catalog()).find(t=>t.id===plan.id)
    return task?.lastDelivery
  },Math.max(0,Date.parse(plan.scheduledAt)-Date.now())+25000)
  assert.equal(record.targetSessionId,plan.target.sessionId)
  assert.equal(record.scheduledAt,plan.scheduledAt)
  assert.ok(Date.parse(record.deliveredAt)>=Date.parse(record.scheduledAt))
  const history=await api('schedule/history',{id:plan.id,limit:10})
  assert.equal(history.records.length,1)
  assert.equal(history.records[0].messageId,record.messageId)
  await app.settled(record.targetSessionId)
  const events=await app.events(record.targetSessionId)
  const message=events.find(e=>e.type==='user/message' && e.data.id===record.messageId)
  assert.equal(message?.data.source.kind,'schedule')
  const reply=events.find(e=>e.type==='assistant/message' && e.seq>message.seq && !e.data.interrupted)
  assert.ok(reply)
  return {scheduleId:plan.id,scheduledAt:record.scheduledAt,deliveredAt:record.deliveredAt,
    sessionId:record.targetSessionId,messageId:record.messageId,inputSeq:message.seq,replySeq:reply.seq}
}
try {
  await app.start()
  await app.ready()
  const workspaceId=await app.makeProject()
  const {active}=await app.snapshot()
  const workflowId=randomUUID()
  await kun('workflow',{operation:{type:'create',id:workflowId,name:'隔离盘点',workspaceId,initial:{
    chatId:active,nodes:[{id:randomUUID(),x:0,y:0,title:'盘点',workspaceId,prompt:worker,
      target:{kind:'new'},expect:'reply',delivery:true}],edges:[]}}})
  // Distinct native one-shots also avoid mixing reminder histories across restarts.
  for (const [index,seconds] of [12,32,68,110].entries()) {
    const title='独立合成提醒 '+index
    const sessionId=await app.create(workspaceId,title)
    const plan=await api('schedule/create',{title,target:{kind:'session',sessionId},
      prompt:'只回复收到本次合成提醒。',timing:{kind:'after',after_seconds:seconds}})
    plans.push(plan)
    const grant=await automation({action:'preview',workflowId,scheduleId:plan.id,mode:'run'})
    await automation({action:'bind',token:grant.token,confirmed:true})
  }
  stage='启用对照'
  const control=await delivered(plans[0])
  const receipt=await until(stage,async()=>(await app.snapshot()).automation.receipts.find(r=>
    r.messageId===control.messageId && r.outcome==='completed'))
  assert.equal(receipt.manual,false)
  assert.equal(workers,1)
  check('H01 启用时对应原生定时回执确实派工一次',{...control,runId:receipt.runId,workers})
  stage='动态停用'
  const disabled=await app.rpc('pluginManager/setBundleEnabled',{name:'dsh-kun',enabled:false})
  assert.equal(disabled.application,'applied')
  assert.ok(disabled.changed)
  await app.button(/^kun$/i).waitFor({state:'hidden',timeout:25000})
  const baseline=state()
  assert.deepEqual(baseline.bindings,plans.map(p=>p.id))
  assert.equal(baseline.runs,1)
  assert.equal(baseline.receipts,1)
  assert.equal(baseline.workers,1)
  proof.baseline=baseline
  for(const [index,label] of ['动态停用','停用后重启','卸载后重启'].entries()){
    stage=label
    if(index){
      await app.reset()
      if(index===2) await app.cmd(app.cli,['plugin','--profile','web','remove','dsh-kun'])
      await app.start()
    }
    await app.page.getByRole('button',{name:/new session/i}).first().waitFor({timeout:60000})
    await app.button(/^kun$/i).waitFor({state:'hidden'})
    const apiStatus=await app.page.evaluate(async()=>(await fetch('/api/kun',{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'snapshot'})})).status)
    assert.equal(apiStatus,404)
    const plan=plans[index+1]
    const armed=(await catalog()).find(t=>t.id===plan.id)
    assert.equal(armed.status,'active')
    assert.equal(armed.scheduledAt,plan.scheduledAt)
    assert.ok(!armed.lastDelivery)
    const observedAt=new Date().toISOString()
    assert.ok(observedAt<plan.scheduledAt,'须在原生计划到期前进入本阶段')
    let background=0
    const count=r=>{if(r.url().endsWith('/api/kun')) background++}
    app.page.on('request',count)
    const native=await delivered(plan)
    await pause(3000)
    app.page.off('request',count)
    assert.equal(background,0)
    assert.equal(workers,1)
    const current=state()
    assert.deepEqual(current,baseline)
    check('H01 '+label+'仍有原生回执和回复，Kun 无新增运行、派工或轮询',{
      observedAt,...native,apiStatus,background,stateDigest:current.digest,newWorkerRequests:workers-1})
  }
  assert.deepEqual(proof.errors,[])
  proof.result='PASS'
} catch(error) {
  proof.result='FAIL'
  proof.failure={stage,message:app.safe(error.message).slice(0,450)}
  console.error(JSON.stringify(proof.failure))
  process.exitCode=1
} finally {
  try {
    for(const {id} of plans) await api('schedule/edit',{id,action:'delete'})
    proof.remaining=(await catalog()).filter(t=>plans.some(p=>p.id===t.id)).length
    assert.equal(proof.remaining,0)
  } catch(error) {
    proof.result='FAIL'
    proof.cleanupError=app.safe(error.message).slice(0,200)
    process.exitCode=1
  }
  proof.requests=app.requests
  proof.ms=Date.now()-started
  await app.finish()
  await app.save('dormant-web')
}
