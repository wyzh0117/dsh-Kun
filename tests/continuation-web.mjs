// Real installed Web Host with a loopback model. Fixture creation uses the
// public Kun API, continuation and run selection use the actual Web controls.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {environment,until,sha} from './native-harness.mjs'
import {text} from './requests-provider.mjs'

const [archive,out]=process.argv.slice(2)
const started=Date.now()
const requests=[]
const note='补充核对蓝色清单，按第二条要求追加数量。'
const hold=Promise.withResolvers()
const temporary='只核本周西区'
const alternative='只核下周东区'
async function reply(body) {
  const prompt=text(body.messages?.findLast(m=>m.role==='user' && /核对[蓝绿]色清单/.test(text(m.content)))?.content)
  const step=prompt.includes(note)?'续办':prompt.includes('核对蓝色清单')?'首次要求':prompt.includes('核对绿色清单')?'新版要求':'其他'
  requests.push(step)
  if(prompt.includes(temporary)) await hold.promise
  return {content:step==='续办'?'蓝色清单已追加 24 件。':step==='新版要求'?'绿色清单 8 件。':'蓝色清单 12 件。'}
}
const E=await environment({archive,out,language:'zh',width:1440,height:900,reply})
const {button,check,snapshot}=E
const command=operation=>E.kun('workflow',{operation})
const automation=request=>E.kun('automation',{request})
let stage='',scheduleId
function step(name) {stage=name;console.log('→',stage)}
const child=randomUUID(),parent=randomUUID()
const receipt=({id,ticketId,sessionId,acceptedSeq,followUp,status,evidence})=>({
  id,ticketId,sessionId,acceptedSeq,followUp,status,replySeq:evidence?.replySeq,
})
async function finished(workflowId,skip=[],count=1) {
  return until('任务回复',async()=>{
    const s=await snapshot()
    const run=s.flows.runs.find(r=>r.workflowId===workflowId && !skip.includes(r.id))
    if(!run || run.attempts.length<count || run.attempts.some(a=>a.status!=='passed')) return
    const tasks=run.attempts.map(a=>s.tasks.find(t=>t.id===a.id)).filter(t=>t?.sessionId)
    if(!tasks.length || tasks.some(t=>t.status!=='completed')) return
    assert.ok(tasks.every(t=>t.ticketId===run.id && t.acceptedSeq!==undefined))
    return {run,tasks}
  },45000)
}
try {
  step('准备独立项目与首版清单')
  await E.start()
  const {page}=E
  page.setDefaultTimeout(18000)
  await E.open()
  await button('否').click()
  const {active:chatId}=await snapshot()
  const workspaceId=await E.makeProject()
  const node={id:randomUUID(),title:'清单执行者',workspaceId,prompt:'核对蓝色清单，报告数量。',
    target:{kind:'new'},x:0,y:0,delivery:true,expect:'reply'}
  const create=(id,name,nodes)=>command({type:'create',id,name,workspaceId,initial:{chatId,nodes,edges:[]}})
  const first=(await create(child,'核对库存',[node])).workflows.find(g=>g.id===child)
  await command({type:'start',workflowId:child,base:JSON.stringify(first)})
  const {run,tasks:[original]}=await finished(child)
  await page.locator('[data-conversation-tabs]').getByRole('tab',{name:'工作流'}).click()
  const editor=page.locator('.kun-flow')
  const dialog=page.locator('dialog[open]').last()
  const click=name=>button(name,dialog).click()
  const graph=editor.getByLabel('选择工作流',{exact:true})
  const records=editor.getByLabel('查看运行记录')
  const details=name=>button('编辑 '+name,editor).click()
  const menu=async name=>{await button('工作流操作',editor).click();await button(name,editor).click()}
  const start=async (name,rule)=>{
    if(name==='另做一次') await menu(name)
    else await button(name,editor).click()
    await dialog.getByText(/将新建独立委托和运行/).waitFor()
    if(rule) {
      await dialog.getByText('本次运行的材料与补充',{exact:true}).click()
      await dialog.getByLabel('本次任务补充').fill(rule)
    }
    await click('确认运行')
    await dialog.waitFor({state:'hidden'})
  }
  step('T19 同一历史运行的原会话接续')
  await graph.selectOption(child)
  await records.selectOption(run.id)
  await editor.getByText('运行快照 · 定义只读').waitFor()
  await details(node.title)
  await dialog.getByText('继续原任务',{exact:true}).click()
  await dialog.getByLabel('补充说明').fill(note)
  await click('发送到原会话')
  await dialog.getByText(/原会话已接收/).waitFor()
  const extra=await until('同一委托续办收到回复',async()=>(await snapshot()).tasks.find(t=>t.followUp?.attemptId===original.id && t.status==='completed'),45000)
  assert.equal(extra.ticketId,run.id)
  assert.equal(extra.sessionId,original.sessionId)
  assert.ok(extra.acceptedSeq>original.acceptedSeq && extra.evidence.replySeq>original.evidence.replySeq)
  assert.equal(requests.filter(r=>r==='续办').length,1)
  const events=await E.events(original.sessionId)
  assert.ok(events.some(e=>JSON.stringify(e).includes(note)))
  assert.ok(events.some(e=>JSON.stringify(e).includes('蓝色清单已追加 24 件')))
  await dialog.getByLabel('原委托续办记录').waitFor()
  await E.shot('continue','历史快照中继续原任务，原会话确认接收并留在原委托')
  check(stage,{original:receipt(original),extra:receipt(extra),nativeReply:'蓝色清单已追加 24 件。'})
  step('T19 重新执行，保留首次尝试')
  await click('重新执行')
  await dialog.waitFor({state:'hidden'})
  const retried=await finished(child,[],2)
  assert.equal(retried.run.id,run.id)
  assert.deepEqual(retried.run.attempts.map(a=>a.number),[1,2])
  assert.equal(retried.tasks[0].id,original.id)
  assert.notEqual(retried.tasks[1].id,original.id)
  check(stage,{attempts:retried.tasks.map(receipt)})
  step('T19 再次运行使用新委托与新会话')
  await records.selectOption('')
  await start('再次运行',temporary)
  await button('暂停',editor).waitFor()
  const running=await until('等待另一次执行开始',async()=>(await snapshot()).tasks.find(t=>t.kind==='workflow' && t.ticketId!==run.id && t.acceptedSeq!==undefined))
  await menu('删除工作流')
  await dialog.getByText(/请先停止第/).first().waitFor()
  assert.ok(await button('确认删除',dialog).isDisabled())
  await click('取消')
  await start('另做一次',alternative)
  const independent=await finished(child,[run.id,running.ticketId])
  hold.resolve()
  const next=await finished(child,[run.id,independent.run.id])
  assert.notEqual(next.tasks[0].sessionId,original.sessionId)
  assert.notEqual(next.run.id,run.id)
  assert.equal(next.run.id,running.ticketId)
  assert.equal(new Set([original.sessionId,running.sessionId,independent.tasks[0].sessionId]).size,3)
  const west=JSON.stringify(await E.events(running.sessionId))
  const east=JSON.stringify(await E.events(independent.tasks[0].sessionId))
  assert.ok(west.includes(temporary) && !west.includes(alternative))
  assert.ok(east.includes(alternative) && !east.includes(temporary))
  check(stage,{next:receipt(next.tasks[0]),parallel:receipt(independent.tasks[0]),inFlightDeleteDisabled:true,
    distinctTemporaryRules:[temporary,alternative]})
  await versions({create,editor,graph,details,first,dialog,menu,click,start,chatId})
  assert.deepEqual(E.proof.errors,[])
} catch(error) {
  E.proof.errors.push(E.safe(stage+' · '+error.message).slice(0,600))
  if(E.page) {
    const status=await E.page.locator('dialog[open] [role=alert],.kun-flow-error').allTextContents().catch(()=>[])
    E.proof.alerts=status.map(v=>E.safe(v).slice(0,200))
    await E.shot('continuation-failure',stage).catch(()=>{})
  }
  throw Error(E.safe(stage+' · '+error.message))
} finally {
  hold.resolve()
  try {
    if(scheduleId) await E.api('schedule/edit',{id:scheduleId,action:'delete'})
  } finally {
    E.proof.elapsedMs=Date.now()-started
    E.proof.requests=E.requests
    E.proof.steps=requests
    try {await E.finish()} finally {await E.save('continuation-web')}
  }
}

async function versions({create,editor,graph,details,first,dialog,menu,click,start,chatId}) {
  step('T22 嵌入固定版本并保留原运行')
  await create(parent,'汇总库存',[])
  await graph.selectOption(parent)
  await editor.getByText('嵌入工作流',{exact:true}).click()
  await button(first.name,editor.locator('.kun-flow-subflow-picker')).click()
  await editor.locator('[data-kun-node]').waitFor()
  await editor.getByText('嵌入工作流',{exact:true}).click()
  await start('运行')
  const old=await finished(parent)
  const embedded=graph=>graph.nodes[0].target.workflow
  const get=async id=>(await snapshot()).flows.workflows.find(g=>g.id===id)
  const pin=await get(parent)
  assert.equal(embedded(pin).origin.version,first.version??1)
  const originalHash=sha(JSON.stringify(old.run.workflow))
  const source=await get(child)
  const updated={...source,nodes:source.nodes.map(n=>({...n,prompt:'核对绿色清单，报告数量。'}))}
  await command({type:'edit',workflowId:child,base:JSON.stringify(source),workflow:updated})
  assert.deepEqual(await get(parent),pin)
  await details(first.name)
  await dialog.getByText(/来源当前为 v2/).waitFor()
  await E.shot('upgrade','原子流程已变，父流程仍固定 v1，须主动升级')
  await click('使用来源流程的新版本')
  await dialog.waitFor({state:'hidden'})
  const current=await get(parent)
  assert.equal(embedded(current).origin.version,2)
  assert.equal(current.version,pin.version+1)
  await start('再次运行')
  const revised=await finished(parent,[old.run.id])
  const history=(await snapshot()).flows.runs.find(r=>r.id===old.run.id)
  assert.equal(sha(JSON.stringify(history.workflow)),originalHash)
  assert.deepEqual(history.attempts,old.run.attempts)
  assert.equal(embedded(history.workflow).origin.version,1)
  assert.equal(embedded(revised.run.workflow).origin.version,2)
  const content=async task=>JSON.stringify(await E.events(task.sessionId))
  assert.match(await content(old.tasks[0]),/蓝色清单 12 件/)
  assert.match(await content(revised.tasks[0]),/绿色清单 8 件/)
  check(stage,{oldRun:old.run.id,oldVersion:pin.version,oldChildVersion:1,oldSnapshot:originalHash,
    afterUpgrade:sha(JSON.stringify(history.workflow)),newRun:revised.run.id,newVersion:current.version,newChildVersion:2,
    original:receipt(old.tasks[0]),updated:receipt(revised.tasks[0]),observed:['蓝色清单 12 件','绿色清单 8 件']})
  step('T22 绑定未来计划后复制，删除前要求解绑')
  const plan=await E.api('schedule/create',{title:'未来库存回查',prompt:'仅提醒库存回查。',target:{kind:'session',sessionId:chatId},timing:{kind:'after',after_seconds:3600}})
  scheduleId=plan.id
  const preview=await automation({action:'preview',workflowId:parent,scheduleId,mode:'run',parallel:false})
  await automation({action:'bind',token:preview.token,confirmed:true})
  await menu('复制工作流')
  await dialog.locator('input[name=name]').fill('库存副本')
  await click('保存')
  await dialog.waitFor({state:'hidden'})
  const state=await snapshot()
  const copy=state.flows.workflows.find(g=>g.name==='库存副本')
  assert.ok(copy && copy.id!==parent)
  assert.equal(state.flows.runs.some(r=>r.workflowId===copy.id),false)
  assert.equal(state.automation.bindings.some(b=>b.workflowId===copy.id),false)
  assert.ok(state.automation.bindings.some(b=>b.workflowId===parent))
  await graph.selectOption(parent)
  await menu('删除工作流')
  await dialog.getByText(/请先解除 1 项定时绑定/).waitFor()
  assert.ok(await button('确认删除',dialog).isDisabled())
  await E.shot('delete-guard','绑定计划时禁用确认删除，并给出解除入口')
  await click('取消')
  await assert.rejects(command({type:'delete',workflowId:parent,base:JSON.stringify(current)}),/定时|计划/)
  assert.ok(await get(parent))
  await automation({action:'unbind',scheduleId})
  assert.equal((await E.api('schedule/edit',{id:scheduleId,action:'delete'})).deleted,true)
  scheduleId=undefined
  assert.equal((await E.rpc('schedule/catalog')).length,0)
  await menu('删除工作流')
  await click('确认删除')
  await dialog.waitFor({state:'hidden'})
  const final=await snapshot()
  assert.equal(final.flows.workflows.some(g=>g.id===parent),false)
  assert.deepEqual(final.flows.runs.find(r=>r.id===old.run.id).workflow,history.workflow)
  assert.equal(embedded(final.flows.workflows.find(g=>g.id===copy.id)).origin.version,2)
  assert.equal(final.flows.runs.length,state.flows.runs.length)
  check(stage,{copy:copy.id,boundDeleteDisabled:true,hostRefused:true,afterUnbindDeleted:true,plansRemaining:0,
    retained:old.run.id,retainedChildVersion:2,copyBindings:0,copyRuns:0})
}
