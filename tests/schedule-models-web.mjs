// Isolated DSH Web. Exercise native delivery receipts with manual runs of a
// recurring plan, no timer mutation. schedule-web covers real wall-clock runs.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { readFile, writeFile } from 'node:fs/promises'
import { environment, until } from './native-harness.mjs'
import { text } from './requests-provider.mjs'

const [archive,out]=process.argv.slice(2)
const provider='kun-fixture', A='kun-request-fixture', B='schedule-b', C='schedule-c'
const routes=[]
const waits=new Map()
async function reply(body) {
  const message=text(body.messages?.findLast(m=>m.role==='user' && (text(m.content).includes('SCHEDULE_WORK_') ||
    [...waits.keys()].some(id=>text(m.content).includes(id))))?.content)
  const hold=[...waits.keys()].find(id=>message.includes(id))
  if (hold) {
    const gate=waits.get(hold)
    gate.seen.resolve()
    await gate.release.promise
  }
  const request=message.match(/SCHEDULE_WORK_[A-Z]+/)?.[0]
  if (request) routes.push({request,model:body.model})
  return {content:'已取得本次合成记录。'}
}
async function beforeStart({cfg}) {
  const base=await readFile(cfg,'utf8')
  const models=[B,C].map(id=>'          - id: '+id+'\n            name: '+id+'\n            contextWindow: 64000')
  await writeFile(cfg,base.replace('            contextWindow: 64000','$&\n'+models.join('\n')))
}
const app=await environment({archive,out,reply,beforeStart})
const {api,kun,snapshot,check}=app
const flow=operation=>kun('workflow',{operation})
const automation=request=>kun('automation',{request})
const definition=async id=>(await snapshot()).flows.workflows.find(w=>w.id===id)
const select=async(sessionId,model)=>{
  const {selected}=await api('session/selectModel',{sessionId,provider,model})
  assert.equal(selected.model,model)
}
const awaitState=(label,test)=>until(label,async()=>{
  const state=await snapshot()
  return test(state) && state
},30000)
const rows=(s,id)=>s.automation?.receipts.filter(r=>r.scheduleId===id)??[]
const completed=(s,id)=>s.tasks.filter(t=>t.workflowId===id && t.status==='completed')
const seen=label=>routes.filter(r=>r.request==='SCHEDULE_WORK_'+label).map(r=>r.model)
async function hold(sessionId) {
  const token=randomUUID()
  const gate={seen:Promise.withResolvers(),release:Promise.withResolvers()}
  waits.set(token,gate)
  await app.prompt(sessionId,token)
  await Promise.race([gate.seen.promise,new Promise((_,reject)=>setTimeout(()=>reject(Error('等待原生请求超时')),20000).unref())])
  await awaitState('原生忙碌会话',s=>s.sessions.some(item=>item.id===sessionId && item.running))
  return async()=>{
    gate.release.resolve()
    await app.settled(sessionId)
    waits.delete(token)
  }
}
try {
  await app.start()
  const workspaceId=await app.makeProject()
  await app.open()
  async function setup(label,kind='new') {
    const {active}=await snapshot()
    const workflowId=randomUUID(), id=randomUUID()
    const node={id,title:label,workspaceId,prompt:'SCHEDULE_WORK_'+label,target:{kind},delivery:true,expect:'reply',x:0,y:0}
    await flow({type:'create',id:workflowId,name:label,workspaceId,initial:{chatId:active,nodes:[node],edges:[]}})
    const native=await api('schedule/create',{title:label,prompt:'仅提醒。',target:{kind:'session',sessionId:active},
      timing:{kind:'every',every_seconds:3600}})
    const scheduleId=native.id
    const bind=async candidates=>{
      const preview=await automation({action:'preview',mode:'run',scheduleId,workflowId,...(candidates && {candidates:{[id]:candidates}})})
      await automation({action:'bind',token:preview.token,confirmed:true})
      return preview.nodes[0]
    }
    // The Host enforces a 60s minimum between real admissions of one plan.
    const ready=async()=>until('原生投递间隔',async()=>{
      const plan=(await app.rpc('schedule/catalog')).find(s=>s.id===scheduleId)
      if (plan.deliveryFloorEndsAt) await delay(Math.max(0,Date.parse(plan.deliveryFloorEndsAt)-Date.now()+25))
      return !plan.deliveryFloorEndsAt && !plan.executionActive
    },90000)
    const trigger=async()=>{
      await ready()
      const entry={label,scheduleId,started:Date.now()}
      ;(app.proof.immediate??=[]).push(entry)
      try {
        entry.status=await automation({action:'run',scheduleId})
      } finally {
        entry.finished=Date.now()
        const history=await api('schedule/history',{id:scheduleId,limit:10})
        const plan=(await app.rpc('schedule/catalog')).find(s=>s.id===scheduleId)
        const state=await snapshot()
        const period=rows(state,scheduleId).find(r=>r.messageId===plan?.lastDelivery?.messageId)
        const grant=state.automation?.bindings.find(b=>b.scheduleId===scheduleId)
        entry.native={next:plan?.scheduledAt,active:!!plan?.executionActive,last:plan?.lastDelivery?.messageId,
          records:history.records.map(({messageId,scheduledAt,deliveredAt,targetSessionId})=>
            ({messageId,scheduledAt,deliveredAt,targetSessionId}))}
        entry.grant=grant && {version:grant.version,blocked:grant.blocked}
        entry.period=period && {messageId:period.messageId,runId:period.runId,outcome:period.outcome,
          manual:period.manual,notice:period.notice}
      }
      assert.equal(entry.status,'started')
      assert.equal(entry.native.next,native.scheduledAt)
      assert.equal(entry.native.records.length,app.proof.immediate.filter(r=>r.scheduleId===scheduleId).length)
      assert.equal(entry.native.records[0].targetSessionId,active)
      assert.equal(entry.native.records[0].messageId,entry.period?.messageId)
      assert.ok(entry.period?.manual && entry.period.runId)
      return entry.status
    }
    const start=async()=>flow({type:'start',workflowId,base:JSON.stringify(await definition(workflowId))})
    const revise=async model=>{
      const current=await definition(workflowId)
      await flow({type:'edit',workflowId,workflow:{...current,nodes:[{...current.nodes[0],model:undefined,modelRequest:{provider,model}}]}})
    }
    return {workflowId,scheduleId,id,bind,start,trigger,revise,native,ready}
  }
  const {active}=await snapshot()
  await select(active,A)
  const draft=await setup('FIRST')
  await select(active,B)
  const preview=await draft.bind()
  assert.ok(preview.model.includes(B))
  assert.equal((await definition(draft.workflowId)).nodes[0].model,undefined)
  await select(active,C)
  await draft.start()
  await awaitState('手动先跑',s=>completed(s,draft.workflowId).length===1)
  const next=await kun('new',{id:active})
  await select(next.id,A)
  await draft.trigger()
  await awaitState('切换聊天后的计划',s=>rows(s,draft.scheduleId)[0]?.outcome==='completed')
  await draft.start()
  const first=await awaitState('普通复用',s=>completed(s,draft.workflowId).length===3)
  assert.deepEqual(seen('FIRST'),[C,B,C])
  assert.equal((await definition(draft.workflowId)).nodes[0].model.model,C)
  assert.equal(first.flows.runs.find(r=>r.id===rows(first,draft.scheduleId)[0].runId).chatId,active)
  check('S01 草稿未锁定，手动先跑，原聊天归档后定时仍按授权，普通复用保留正式值',
    {preview:preview.model,models:seen('FIRST'),sessions:completed(first,draft.workflowId).map(t=>t.sessionId)})

  const scheduled=await setup('TIMED')
  await select(next.id,B)
  await scheduled.bind()
  await select(next.id,A)
  await scheduled.trigger()
  await awaitState('定时先跑',s=>rows(s,scheduled.scheduleId)[0]?.outcome==='completed')
  await scheduled.start()
  await awaitState('定时后复用',s=>completed(s,scheduled.workflowId).length===2)
  await scheduled.revise(C)
  await scheduled.trigger()
  await awaitState('旧版定时不变',s=>rows(s,scheduled.scheduleId)[1]?.outcome==='completed')
  await scheduled.bind()
  await scheduled.trigger()
  const updated=await awaitState('新授权',s=>rows(s,scheduled.scheduleId)[2]?.outcome==='completed')
  assert.deepEqual(seen('TIMED'),[B,B,B,C])
  assert.deepEqual(rows(updated,scheduled.scheduleId).map(r=>r.version),[1,1,2])
  assert.equal((await app.rpc('schedule/catalog')).find(s=>s.id===scheduled.scheduleId).scheduledAt,scheduled.native.scheduledAt)
  check('S02 定时首跑与普通复用同配置，按原版执行直至明确重新授权，原生周期不变',
    {models:seen('TIMED'),receipts:rows(updated,scheduled.scheduleId).map(({version,runId,messageId})=>({version,runId,messageId}))})

  const race=await setup('RACE')
  await select(next.id,B)
  await race.bind()
  await select(next.id,C)
  await Promise.all([race.start(),race.trigger()])
  const both=await awaitState('近同时启动',s=>completed(s,race.workflowId).length===2)
  const baseline=(await definition(race.workflowId)).nodes[0].model.model
  assert.ok([B,C].includes(baseline))
  const [period]=rows(both,race.scheduleId)
  const runs=both.flows.runs.filter(r=>r.workflowId===race.workflowId)
  assert.equal(runs.length,2)
  for (const run of runs) assert.equal(run.workflow.nodes[0].model.model,period.runId===run.id?B:baseline)
  assert.deepEqual(seen('RACE').sort(),[B,baseline].sort())
  check('S02 近同时启动，计划采用授权，手动采用同版首次基准',{baseline,models:seen('RACE'),period:period.runId})

  // Recreate the other arrival order deterministically. The manual canvas
  // has read its draft but the scheduled launch wins before the POST arrives.
  const late=await setup('LATE')
  await select(next.id,B)
  await late.bind()
  await select(next.id,C)
  const pending={type:'start',workflowId:late.workflowId,base:JSON.stringify(await definition(late.workflowId))}
  await late.trigger()
  await awaitState('先入库的定时运行',s=>rows(s,late.scheduleId)[0]?.outcome==='completed')
  await flow(pending)
  const arrived=await awaitState('稍后到达的同版启动',s=>completed(s,late.workflowId).length===2)
  assert.deepEqual(seen('LATE'),[B,B])
  assert.equal(rows(arrived,late.scheduleId).length,1)
  assert.equal((await definition(late.workflowId)).version,1)
  await late.revise(C)
  await assert.rejects(flow(pending),/草稿已更新/)
  assert.equal((await snapshot()).flows.runs.filter(r=>r.workflowId===late.workflowId).length,2)
  assert.deepEqual(seen('LATE'),[B,B])
  check('S02 手动请求在正式值落定后到达，沿用同版基准。长期改版后拒绝旧请求',
    {models:seen('LATE'),period:rows(arrived,late.scheduleId)[0].runId,
      tickets:completed(arrived,late.workflowId).map(t=>t.ticketId)})

  const pool=await setup('POOL','auto')
  const alice=await app.create(workspaceId,'甲'), bob=await app.create(workspaceId,'乙')
  await select(alice,A)
  await select(bob,B)
  const selection=await pool.bind([alice,bob])
  assert.ok(selection.model.includes('甲') && selection.model.includes('乙') && selection.model.includes(A) && selection.model.includes(B))
  const freeAlice=await hold(alice)
  await pool.trigger()
  await awaitState('候选乙',s=>rows(s,pool.scheduleId)[0]?.outcome==='completed')
  await freeAlice()
  await pool.ready()
  const freeBob=await hold(bob)
  await pool.trigger()
  await awaitState('候选甲',s=>rows(s,pool.scheduleId)[1]?.outcome==='completed')
  await freeBob()
  assert.equal((await definition(pool.workflowId)).nodes[0].model,undefined)
  await pool.revise(A)
  const limited=await pool.bind([alice,bob])
  assert.match(limited.model,/不符合指定要求/)
  await pool.ready()
  const release=await hold(alice)
  await pool.trigger()
  const busy=await awaitState('只排队给甲',s=>s.tasks.some(t=>t.workflowId===pool.workflowId && t.sessionId===alice && t.status==='accepted'))
  assert.equal(completed(busy,pool.workflowId).length,2)
  await release()
  await awaitState('甲收件',s=>rows(s,pool.scheduleId)[2]?.outcome==='completed')
  await select(alice,C)
  await pool.trigger()
  const denied=await awaitState('拒绝沿用改选后的旧授权',s=>rows(s,pool.scheduleId)[3]?.outcome==='obstructed')
  assert.deepEqual(seen('POOL'),[B,A,A])
  assert.deepEqual(completed(denied,pool.workflowId).map(t=>t.sessionId),[bob,alice,alice])
  const blocked=rows(denied,pool.scheduleId)[3]
  assert.ok(!denied.tasks.some(t=>t.ticketId===blocked.runId))
  await select(alice,A)
  await pool.trigger()
  const recovered=await awaitState('新期重新核实',s=>rows(s,pool.scheduleId)[4]?.outcome==='completed')
  assert.deepEqual(seen('POOL'),[B,A,A,A])
  assert.equal(rows(recovered,pool.scheduleId)[3].outcome,'obstructed')
  const old=recovered.flows.runs.find(r=>r.id===blocked.runId)
  await flow({type:'retry',workflowId:pool.workflowId,nodeId:pool.id,runId:old.id,attemptId:old.attempts[0].id})
  const retried=await awaitState('明确补做候选任务',s=>rows(s,pool.scheduleId)[3]?.outcome==='completed')
  assert.deepEqual(seen('POOL'),[B,A,A,A,A])
  assert.equal(retried.tasks.find(t=>t.ticketId===old.id).sessionId,alice)
  check('S04、S05 依各自授权跨期选择，先过滤模型再排队，改选不代批，恢复与补做分别处理',
    {selection:selection.model,limited:limited.model,models:seen('POOL'),blocked:blocked.runId,
      tasks:completed(retried,pool.workflowId).map(({ticketId,sessionId})=>({ticketId,sessionId}))})
} catch(error) {
  app.proof.errors.push(app.safe(error.message))
  const state=await snapshot().catch(()=>null)
  if(state) app.proof.failure={routes,rows:state.automation?.receipts.map(r=>[r.title,r.outcome,r.notice]),
    attempts:state.flows.runs.map(run=>run.attempts.map(a=>[a.status,a.result?.summary])),
    tasks:state.tasks.filter(t=>t.kind==='workflow').map(t=>[t.title,t.status])}
  console.error(app.safe(error.stack),app.proof.failure)
  process.exitCode=1
} finally {
  for(const gate of waits.values()) gate.release.resolve()
  if(app.page) for(const task of await app.rpc('schedule/catalog').catch(()=>[])) {
    await automation({action:'unbind',scheduleId:task.id}).catch(()=>{})
    await api('schedule/edit',{id:task.id,action:'delete'}).catch(()=>{})
  }
  app.proof.requests=app.requests
  await app.finish()
  await app.save('schedule-models-web')
}
