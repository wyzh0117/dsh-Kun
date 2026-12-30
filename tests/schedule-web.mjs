// node tests/schedule-web.mjs <tarball> <validation-directory>
// Real wall-clock test. No schedule, Session, or Kun storage is edited directly.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { environment, until } from './native-harness.mjs'
import { call, text } from './requests-provider.mjs'

const [archive,out] = process.argv.slice(2)
const started=Date.now()
// Keep real time and genuine offline periods on loaded CI workers too.
const minutes=process.env.KUN_TEST_SLOW==='1'?2:1
const period=minutes*60000
const titles=['每日订单待确认','并行库存抽查','一次性清单整理','指定模型周报','独立检查','任一通过','等待周报']
const prompts=['ORDER_REVIEW','STOCK_REVIEW','LIST_REVIEW','MODEL_REVIEW','INDEPENDENT_CHECK','ANY_SUCCESS','REQUIRES_REPORT']
let rule
let creations=0
const businessCalls=titles.map(()=>0)
const alternate='fixture-scheduled-review'
const routes=[]
let initialConfig
let enabled=true
// Only adjust the controlled provider's advertised models, with this Host stopped.
async function beforeStart({cfg}) {
  initialConfig??=await readFile(cfg,'utf8')
  const extra='          - id: '+alternate+'\n            name: 第二受控模型\n            contextWindow: 64000'
  const overlay=enabled ? initialConfig.replace('            contextWindow: 64000','$&\n'+extra) : initialConfig
  assert.equal(overlay.includes(alternate),enabled)
  await writeFile(cfg,overlay)
}
const reply = body => {
  const messages=body.messages??[]
  const last=messages.findLastIndex(m=>m.role==='user' && (text(m.content).includes('CREATE_SYNTHETIC_PLAN') ||
    prompts.some(p=>text(m.content).includes(p))))
  const content=text(messages[last]?.content)
  const index=prompts.findIndex(p=>content.includes(p))
  if(index>=0) { routes.push({title:titles[index],model:body.model}); businessCalls[index]++; return {content:'已核对本期合成材料。'} }
  if(content.includes('CREATE_SYNTHETIC_PLAN') && !messages.slice(last+1).some(m=>m.role==='tool') && !creations) {
    if (!body.tools.some(t=>t.function?.name==='schedule_create')) {
      console.log('Native schedule tool unavailable', body.tools?.map(t=>t.function?.name))
      return {content:'无法调用原生定时工具。'}
    }
    const first=new Date(Date.now()+23000*minutes).toISOString().slice(0,19).replace(/[-:]/g,'')+'Z'
    rule='DTSTART:'+first+'\nRRULE:FREQ=MINUTELY;INTERVAL='+minutes+';COUNT=4'
    creations++
    return call('schedule_create',{title:titles[0],prompt:'仅提醒 A，无需执行业务。',target:'this_session',rrule:rule})
  }
  return {content:'合成提醒已收到。'}
}

const app=await environment({archive,out,reply,beforeStart})
const {api,kun,snapshot,check}=app
const automation=request=>kun('automation',{request})
const catalog=()=>app.rpc('schedule/catalog')
const ids=[]
try {
  await app.start()
  app.page.setDefaultTimeout(25000)
  const workspaceId=await app.makeProject()
  await app.open()
  const {active}=await snapshot()
  await app.prompt(active,'CREATE_SYNTHETIC_PLAN 请创建隔离的周期提醒，仅发送合成标识。')
  const original=await until('原生 schedule_create',async()=>(await catalog()).find(item=>item.title===titles[0]))
  assert.equal(creations,1)
  assert.equal(original.target.sessionId,active)
  ids.push(original.id)
  for (const index of [1,2,3]) {
    const native=await api('schedule/create',{ title:titles[index], prompt:'仅提醒 '+index+'，无需执行业务。',
      target:{kind:'session',sessionId:active}, timing:index!==2?{kind:'rrule',rrule:rule}:{kind:'after',after_seconds:17*minutes} })
    ids.push(native.id)
  }
  for(const [i,scheduleId] of ids.entries()) {
    const workflowId=randomUUID()
    const node={id:randomUUID(),title:titles[i],workspaceId,prompt:prompts[i],target:{kind:'new'},
      x:0,y:0,delivery:true,expect:i>=2?'reply':'manual',
      ...(i===3 && {agentPreset:'standard',model:{provider:'kun-fixture',model:alternate}})}
    const nodes=[node], edges=[]
    if (i===3) {
      for (const j of [4,5,6]) nodes.push({...node,id:randomUUID(),title:titles[j],prompt:prompts[j],model:undefined})
      for (const [from,to,condition] of [[0,2,'any'],[1,2,'any'],[0,3,'success']])
        edges.push({id:randomUUID(),from:nodes[from].id,to:nodes[to].id,condition,transfer:[]})
    }
    await kun('workflow',{operation:{type:'create',id:workflowId,name:titles[i],workspaceId,initial:{chatId:active,nodes,edges}}})
    const preview=await automation({action:'preview',workflowId,scheduleId,mode:'run',parallel:i===1})
    await automation({action:'bind',token:preview.token,confirmed:true})
  }
  await app.button('Automation tasks').click()
  await app.page.getByText(titles[0],{exact:true}).first().waitFor()
  const first=Date.parse(original.scheduledAt)
  const second=first+period
  const before=await snapshot()
  assert.equal(before.automation.bindings.length,4)
  assert.equal(before.flows.runs.length,0)
  assert.ok((await catalog()).every(task=>!task.lastDelivery))
  await app.reset()
  assert.ok(Date.now()<first)
  check('原生工具与计划界面 · 四项授权完成，首次触发前正常退出',{plans:titles.slice(0,4),first:original.scheduledAt})
  await delay(Math.max(0,second-Date.now()+1500))
  const restarted=Date.now()
  enabled=false
  await app.start()
  app.page.setDefaultTimeout(25000)
  const caught=await until('跨期补发',async()=>{
    const state=await snapshot()
    return state.automation?.receipts.length===4 && state.automation.receipts.filter(r=>r.runId).length===4 && state.automation.receipts.some(r=>r.outcome==='partial') && state.tasks.filter(t=>t.kind==='workflow' && t.status==='completed').length===5 && state
  },30000)
  const records=await Promise.all(ids.map(async id=>(await api('schedule/history',{id,limit:10})).records))
  assert.deepEqual(records.map(rows=>rows.length),[1,1,1,1])
  assert.equal(records[0][0].messageId,records[1][0].messageId)
  for (const [index,rows] of records.entries()) {
    const receipt=rows[0]
    const local=caught.automation.receipts.find(r=>r.scheduleId===ids[index])
    if(index!==2) assert.equal(Date.parse(receipt.scheduledAt),second)
    assert.ok(Date.parse(receipt.deliveredAt)>=restarted)
    assert.equal(receipt.targetSessionId,active)
    assert.equal(receipt.messageId,local.messageId)
    assert.equal(receipt.scheduledAt,local.scheduledAt)
    if (index===3) {
      assert.equal(local.outcome,'partial')
      assert.match(local.notice,/已交付.*独立检查.*任一通过.*未完成.*指定模型周报.*等待周报/)
      assert.equal(businessCalls[index],0)
      assert.deepEqual(businessCalls.slice(3),[0,1,1,0])
      check('S03 指定模型暂时不可用，独立检查与任一通过已交付，真实依赖等待',{notice:local.notice,model:alternate,runId:local.runId})
      continue
    }
    assert.ok(caught.flows.runs.some(run=>run.id===local.runId))
    assert.ok(caught.tasks.some(t=>t.ticketId===local.runId && t.status==='completed'))
  }
  assert.equal(caught.automation.receipts.find(r=>r.scheduleId===ids[2]).outcome,'completed')
  const firstRun=caught.automation.receipts.find(r=>r.scheduleId===ids[0]).runId
  await kun('workflow',{operation:{type:'pause',workflowId:caught.flows.runs.find(run=>run.id===firstRun).workflowId,runId:firstRun}})
  check('跨两期仅采用最近一期，共享消息的有效计划各启动一次，一次性任务补发完成',{
    restarted:new Date(restarted).toISOString(),receipts:caught.automation.receipts.map(r=>({
      title:r.title,scheduleId:r.scheduleId,scheduledAt:r.scheduledAt,deliveredAt:r.deliveredAt,messageId:r.messageId,
      startedAt:r.startedAt,runId:r.runId,outcome:r.outcome,
    })),
  })
  await app.reset()
  enabled=true
  await app.start()
  app.page.setDefaultTimeout(25000)
  await app.open()
  const again=await snapshot()
  assert.equal(again.flows.runs.length,4)
  assert.equal(again.automation.receipts.length,4)
  check('二次重启接回原运行，未重复启动',{runs:again.flows.runs.length})
  const [next,notice]=await Promise.all([until('上期暂停与获准并行',async()=>{
    const state=await snapshot()
    return state.automation.receipts.length>=7 && state.automation.receipts.some(r=>r.scheduleId===ids[3] && r.outcome==='completed') && state.tasks.filter(t=>t.kind==='workflow' && t.status==='completed').length>=10 && state
  },period+30000),app.page.locator('.kun-toast').filter({hasText:' skipped.'}).getAttribute('title',{timeout:period+30000})])
  const skipped=next.automation.receipts.find(row=>row.outcome==='skipped')
  assert.equal(skipped.previousRunId,firstRun)
  assert.match(skipped.notice,/每日订单待确认.*已跳过.*暂停.*下次计划/)
  assert.equal(Date.parse(skipped.scheduledAt),second+period)
  // Native receipts retain their original text. Only Kun's display is localized.
  const parts=skipped.notice.match(/^每日订单待确认 (.+) 已跳过，(.+) 的任务仍在暂停。 下次计划 (.+)。$/u)
  assert.ok(parts)
  assert.equal(notice,`每日订单待确认 ${parts[1]} skipped. The task from ${parts[2]} is still paused. Next run: ${parts[3]}.`)
  assert.equal(next.flows.runs.length,6)
  assert.deepEqual(routes.filter(r=>r.title===titles[3]).map(r=>r.model),[alternate])
  assert.ok(routes.filter(r=>r.title!==titles[3]).every(r=>r.model==='kun-request-fixture'))
  check('指定模型恢复仅运行新一期，默认模型路径不变',{routes:[...routes]})
  assert.deepEqual(businessCalls,[1,2,1,1,2,2,1])
  assert.equal(new Set(next.tasks.filter(t=>t.kind==='workflow').map(t=>t.sessionId)).size,10)
  check('上期暂停逐次告知，独立并行按授权另开运行和执行会话',{
    toastVisible:true,notice:skipped.notice,previousRunId:firstRun,scheduledAt:skipped.scheduledAt,runIds:next.flows.runs.map(run=>run.id),businessCalls:[...businessCalls],
  })
  const originalPeriod=next.automation.receipts.find(row=>row.outcome==='partial')
  const ticket=next.flows.runs.find(r=>r.id===originalPeriod.runId)
  const blocked=ticket.attempts.find(a=>a.status==='blocked' && a.nodeId===ticket.workflow.nodes[0].id)
  assert.ok(blocked && !blocked.receiptId)
  await kun('workflow',{operation:{type:'retry',workflowId:ticket.workflowId,runId:ticket.id,nodeId:blocked.nodeId,attemptId:blocked.id}})
  const resumed=await until('明确补做旧期',async()=>{
    const state=await snapshot()
    return state.automation.receipts.some(r=>r.runId===ticket.id && r.outcome==='completed') && state
  })
  assert.deepEqual(businessCalls,[1,2,1,2,2,2,2])
  assert.equal(resumed.flows.runs.length,next.flows.runs.length)
  assert.equal(resumed.tasks.filter(t=>t.ticketId===ticket.id && t.status==='completed').length,4)
  check('S04 新期照常运行，明确补做仅接回上期未完成的周报和依赖',{ticket:ticket.id,blocked:blocked.id,businessCalls,routes})
  for (const id of ids) {
    const result=await automation({action:'unbind',scheduleId:id})
    assert.equal(result.native,'unchanged')
    assert.equal((await api('schedule/edit',{id,action:'delete'})).deleted,true)
  }
  assert.equal((await catalog()).length,0)
  check('解除用户计划绑定后原生计划保持原状，测试清理已删除全部合成计划')
} catch(error) {
  app.proof.errors.push(app.safe(error.message))
  const state=await snapshot().catch(()=>null)
  if(state) app.proof.failure={creations,rows:state.automation?.receipts.map(r=>[r.title,r.outcome,r.notice]),bindings:state.automation?.bindings.map(r=>r.blocked),
    runs:state.flows.runs.map(run=>run.attempts.map(a=>[a.status,a.result?.summary])),businessCalls}
  console.error(app.safe(error.stack),app.proof.failure)
  process.exitCode=1
} finally {
  if(app.page) for(const task of await catalog().catch(()=>[]))
    await api('schedule/edit',{id:task.id,action:'delete'}).catch(()=>{})
  app.proof.requests=app.requests
  app.proof.elapsedMs=Date.now()-started
  await app.finish()
  await app.save('schedule-web')
}
