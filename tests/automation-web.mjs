// node tests/automation-web.mjs <tarball> <validation-directory>
// Native Web plus a synthetic provider with two deliberately held answers.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { environment, until } from './native-harness.mjs'
import { text } from './requests-provider.mjs'

const [archive,out] = process.argv.slice(2)
const started=Date.now()
const scale=process.env.KUN_TEST_SLOW==='1'?3:1
const calls={pure:0,input:0,workers:0,newer:0,manual:0,forwarded:0}
const original='APPROVED_PRICE_REPORT'
const newer='NEW_PRICE_REPORT'
const result='接收端当期数据为蓝莓 120 份。'
const gate=Promise.withResolvers()
const reply=async body=>{
  const user=body.messages.filter(m=>m.role==='user').map(m=>text(m.content)).join('\n')
  if(user.includes('PURE_REMINDER') || user.includes('BUSINESS_REMINDER')) {
    const input=user.includes('BUSINESS_REMINDER')
    calls[input?'input':'pure']++
    await Promise.race([gate.promise,delay(28000*scale,undefined,{ref:false})])
    return {content:input?result:'仅收到提醒。'}
  }
  if (user.includes('工作流的定时触发提醒')) calls.manual++
  if (user.includes(newer)) calls.newer++
  if (user.includes(original)) {
    calls.workers++
    if(user.includes(result)) calls.forwarded++
  }
  return {content:'完成合成价格报告。'}
}
const app=await environment({archive,out,reply,language:'zh'})
const {api,kun,snapshot,check}=app
const automation=request=>kun('automation',{request})
const catalog=()=>app.rpc('schedule/catalog')
const flow=operation=>kun('workflow',{operation})
const untilState=(name,predicate)=>until(name,async()=>{
  const state=await snapshot()
  return predicate(state)&&state
},20000*scale)
const dialog=()=>app.page.getByRole('dialog',{name:'自动化任务',exact:true})
const click=async name=>app.button(name,dialog()).click()
const bindDialog=async()=>{
  await dialog().getByRole('checkbox',{name:/新回执自动运行/}).check()
  await click('核对授权')
  await dialog().getByRole('region',{name:'核对自动化授权'}).getByText(original,{exact:true}).waitFor()
  await click('确认授权自动运行')
  await dialog().getByText('已绑定原生自动化。',{exact:true}).waitFor()
  await click('关闭')
}
const records=(state,id)=>state.automation?.receipts.filter(row=>row.scheduleId===id)??[]
// Keep provenance for both reminders, including failures. Native context
// producers may change between host versions. Do not retain their payloads.
async function traceReceipt(id) {
  const [entry]=(await api('schedule/history',{id,limit:10})).records
  if (!entry) return
  const events=await app.events(entry.targetSessionId)
  const scheduleQueue=events.filter(e=>e.type==='agent/inbox/spliced').flatMap(({seq,data})=>
    data.inserted.filter(m=>m.source.kind==='schedule').map(m=>({seq,id:m.id,target:data.target})))
  return {messageId:entry.messageId,scheduleQueue,events:events.filter(e=>e.type==='user/message'||e.type==='assistant/message'||
    e.type==='turn/start'||e.type==='turn/end').map(({type,seq,data})=>{
    const line=type==='user/message' && text(data.content).split('\n').find(row=>row.startsWith('reminders_json: '))
    return {seq,type,source:data.source?.kind,form:data.source?.form,id:type==='user/message'?data.id:undefined,
      ...(line && {batchCount:JSON.parse(line.slice('reminders_json: '.length)).length})}
  })}
}
const schedules=[]
try {
  await app.start()
  app.page.setDefaultTimeout(25000)
  const workspaceId=await app.makeProject()
  await app.open()
  const {active}=await snapshot()
  const workflowId=randomUUID()
  const node={id:randomUUID(),title:'价格报告',workspaceId,prompt:original,target:{kind:'new'},x:0,y:0,delivery:true,expect:'reply'}
  await flow({type:'create',id:workflowId,name:'蓝莓报价',workspaceId,initial:{chatId:active,nodes:[node],edges:[]}})
  const tab=name=>app.page.locator('[data-conversation-tabs]').getByRole('tab',{name,exact:true})
  await tab('工作流').click()
  await app.button('工作流操作').click()
  await app.button('定时运行').click()
  assert.equal(await dialog().getByLabel('绑定工作流').inputValue(),workflowId)
  await dialog().getByLabel('触发方式').selectOption('every')
  await dialog().getByLabel('每隔多少分钟').fill('15')
  await bindDialog()
  const [owned]=await catalog()
  assert.equal(owned.target.sessionId,active)
  assert.ok(!owned.prompt.includes(original))
  await tab('对话').click()
  const openDialog=async()=>{
    await app.button('更多操作').click()
    await app.page.getByRole('menuitem',{name:'自动化任务',exact:true}).click()
    await dialog().waitFor()
  }
  await openDialog()
  await click('立即执行')
  const manual=await untilState('手动运行完成',s=>records(s,owned.id)[0]?.outcome==='completed')
  assert.equal(records(manual,owned.id)[0].manual,true)
  assert.equal((await catalog())[0].scheduledAt,owned.scheduledAt)
  await click('解除绑定')
  await dialog().getByText('已解除绑定并暂停 Kun 创建的原生提醒。').waitFor()
  assert.equal((await catalog())[0].status,'paused')
  await click('关闭')
  check('工作流菜单新建专属提醒，手动执行不移动周期，解除绑定核实暂停',{scheduledAt:owned.scheduledAt,runId:records(manual,owned.id)[0].runId})
  const modified=await automation({action:'preview',workflowId,mode:'draft',create:{title:'已修改的提醒',minutes:8,sessionId:active}})
  await automation({action:'bind',token:modified.token,confirmed:true})
  const changed=(await catalog()).find(item=>item.title==='已修改的提醒')
  await api('schedule/edit',{id:changed.id,action:'update',patch:{prompt:'用户接管此计划'}})
  assert.equal((await automation({action:'unbind',scheduleId:changed.id})).native,'modified')
  assert.equal((await catalog()).find(item=>item.id===changed.id).status,'active')
  check('用户实质修改后的提醒保留运行，由用户决定是否停用')
  for (const [i,title] of ['纯触发','当期输入'].entries()) {
    const sessionId=await app.create(workspaceId,title+'接收会话')
    const task=await api('schedule/create',{title,prompt:i?'BUSINESS_REMINDER':'PURE_REMINDER',
      target:{kind:'session',sessionId},timing:{kind:'after',after_seconds:13*scale}})
    schedules.push(task)
    await openDialog()
    await dialog().getByLabel('原生自动化',{exact:true}).selectOption(task.id)
    await dialog().getByLabel('绑定工作流').selectOption(workflowId)
    await dialog().getByRole('checkbox',{name:/新回执自动运行/}).check()
    if(i) await dialog().getByLabel('原生提醒的业务结果').selectOption(node.id)
    await bindDialog()
  }
  const [pure,business]=schedules
  const [definition]=(await snapshot()).flows.workflows
  await flow({type:'edit',workflowId,workflow:{...definition,nodes:[{...definition.nodes[0],prompt:newer}]}})
  const next=await kun('new',{id:active})
  assert.notEqual(next.id,active)
  const pending=await untilState('纯触发已启动，业务输入仍等待',s=>records(s,pure.id)[0]?.outcome==='completed' &&
    records(s,business.id)[0]?.outcome==='waiting' && calls.input>0 && calls.pure>0)
  assert.equal(calls.forwarded,0)
  assert.equal(calls.workers,2)
  assert.equal(calls.newer,0)
  check('原生模型尚未答复时纯触发已完成，带业务输入的计划仅有原生回执',{calls:{...calls}})
  gate.resolve()
  const completed=await untilState('业务输入到达并完成',s=>records(s,business.id)[0]?.outcome==='completed')
  const rows=completed.automation.receipts.filter(r=>schedules.some(s=>s.id===r.scheduleId))
  assert.equal(rows.length,2)
  assert.equal(calls.forwarded,1)
  assert.equal(calls.newer,0)
  assert.equal(calls.workers,3)
  assert.equal(new Set(completed.tasks.filter(t=>t.kind==='workflow').map(t=>t.sessionId)).size,3)
  for(const row of rows) {
    const run=completed.flows.runs.find(run=>run.id===row.runId)
    assert.equal(run.workflow.nodes[0].prompt,original)
    assert.equal(run.chatId,active)
    assert.equal(row.version,definition.version)
    const native=(await api('schedule/history',{id:row.scheduleId,limit:10})).records
    assert.equal(native.length,1)
    assert.equal(native[0].messageId,row.messageId)
    const sessionEvents=await app.events(native[0].targetSessionId)
    const answer=sessionEvents.find(e=>e.type==='assistant/message')
    assert.ok(answer)
    if(row.scheduleId===pure.id) assert.ok(Date.parse(row.startedAt)<answer.time)
    else { assert.equal(row.inputSeq,answer.seq); assert.equal(run.inputs[node.id],result) }
    assert.equal((await automation({action:'unbind',scheduleId:row.scheduleId})).native,'unchanged')
  }
  check('切换对话与保存新版后仍使用原授权版本，业务回复按当期原件传递，用户计划不被暂停',{
    rows:rows.map(({title,scheduledAt,deliveredAt,messageId,startedAt,runId,outcome,version,inputSeq})=>
      ({title,scheduledAt,deliveredAt,messageId,startedAt,runId,outcome,version,inputSeq})),calls,
  })
  assert.equal((await snapshot()).automation.bindings.length,0)
  const named=await app.create(workspaceId,'指定的复核者')
  const specific=randomUUID()
  await flow({type:'create',id:specific,name:'指定会话复核',workspaceId,initial:{chatId:next.id,
    nodes:[{...node,id:randomUUID(),target:{kind:'existing',sessionId:named}}],edges:[]}})
  const existing=await api('schedule/create',{title:'不可替换指定会话',prompt:'仅提醒，不执行业务。',target:{kind:'session',sessionId:next.id},
    timing:{kind:'after',after_seconds:7*scale}})
  const grant=await automation({action:'preview',workflowId:specific,scheduleId:existing.id,mode:'run'})
  await automation({action:'bind',token:grant.token,confirmed:true})
  await api('workspace/archiveSession',{sessionId:named})
  const refused=await untilState('指定会话归档后未派发',s=>records(s,existing.id)[0]?.outcome==='blocked')
  const denied=records(refused,existing.id)[0]
  assert.equal(denied.runId,undefined)
  assert.equal(calls.workers,3)
  assert.equal(refused.flows.runs.length,3)
  assert.equal((await automation({action:'unbind',scheduleId:existing.id})).native,'unchanged')
  check('指定执行会话归档后收到提醒并停止该期，不换人或改用默认会话',{
    title:denied.title,scheduledAt:denied.scheduledAt,messageId:denied.messageId,outcome:denied.outcome,notice:denied.notice,
  })
} catch(error) {
  app.proof.errors.push(app.safe(error.message))
  const state=await snapshot().catch(()=>null)
  if(state) app.proof.failure={rows:state.automation?.receipts.map(r=>[r.title,r.outcome,r.notice]),bindings:state.automation?.bindings.map(r=>r.blocked),
    runs:state.flows.runs.map(run=>run.attempts.map(a=>[a.status,a.result?.summary])),calls}
  console.error(app.safe(error.stack),app.proof.failure,await app.page?.locator('.kun-automation-error').allTextContents().catch(()=>[]))
  process.exitCode=1
} finally {
  gate.resolve()
  app.proof.nativeOrigins=await Promise.all(schedules.map(s=>traceReceipt(s.id).catch(()=>null)))
  if(app.page) for(const task of await catalog().catch(()=>[]))
    await api('schedule/edit',{id:task.id,action:'delete'}).catch(()=>{})
  app.proof.requests=app.requests
  app.proof.elapsedMs=Date.now()-started
  await app.finish()
  await app.save('automation-web')
}
