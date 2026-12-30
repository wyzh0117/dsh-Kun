// node tests/status-web.mjs <tarball> <validation directory>
// The model is synthetic. All status calls, selections and completion records
// come from the installed plugin and an isolated Web Host.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { environment } from './native-harness.mjs'
import { call, next, text } from './requests-provider.mjs'

const [archive,out]=process.argv.slice(2)
const started=Date.now()
const results=[]
let leaked=false
let invalid=false
const reply=body=>{
  const messages=body.messages
  const last=messages.findLastIndex(m=>m.role==='user' && text(m.content).includes('KUN_FIXTURE_'))
  const marker=text(messages[last]?.content)
  if (marker.includes('KUN_FIXTURE_ERROR')) throw new Error('synthetic provider failure')
  if (!marker.includes('KUN_FIXTURE_STATUS')) return next(body)
  if (marker.includes('NEW_CHAT') && JSON.stringify(body).includes('OLD_CHAT_PRIVATE')) leaked=true
  const tool=messages.slice(last+1).find(m=>m.role==='tool')
  if (!tool) return call('kun_status',{filter:'all'})
  try { results.push(JSON.parse(text(tool.content))) } catch { invalid=true }
  return {content:'已收到合成状态。'}
}
const app=await environment({archive,out,reply,initial:false})
const {api,kun,events,create,prompt,settled,snapshot,makeProject,open,check}=app
const startedSessions=[]
try {
  await app.start()
  app.page.setDefaultTimeout(30000)
  const proceed=app.button('Continue')
  await proceed.waitFor({timeout:45000})
  await proceed.click()
  await proceed.waitFor({state:'hidden'})
  const a=await makeProject()
  const secondary=join(app.root,'secondary')
  await mkdir(secondary)
  const b=await makeProject(secondary)
  await open()
  const approval=await create(a,'权限')
  const question=await create(b,'问题')
  const failure=await create(a,'失败')
  startedSessions.push(approval,question,failure)
  const ask=async(sessionId,kind)=>{
    await prompt(sessionId,'KUN_FIXTURE_'+kind.toUpperCase())
    const {state}=await settled(sessionId,'input-required')
    assert.deepEqual(state.pendingInput,[kind])
  }
  const query=async(marker)=>{
    const {active}=await snapshot()
    const before=results.length
    await kun('send',{message:{id:randomUUID(),chatId:active,text:'KUN_FIXTURE_STATUS '+marker,mode:'queue'}})
    await settled(active)
    assert.equal(invalid,false,'status tool did not return JSON')
    assert.equal(results.length,before+1,'missing status tool result')
    const {items,totals,combined,kun:own}=results.at(-1)
    assert.equal(own.id,active)
    assert.equal(own.running,true)
    assert.equal(combined.sessions,totals.sessions+1)
    assert.equal(combined.running,totals.running+1)
    assert.equal(combined.requests,totals.requests)
    assert.equal(items.some(row=>row.id===active),false)
    return {items,totals,combined}
  }
  await ask(approval,'approval')
  await ask(question,'question')
  await prompt(failure,'KUN_FIXTURE_ERROR')
  await settled(failure)
  assert.equal((await events(failure)).findLast(e=>e.type==='turn/end').data.reason.kind,'error')
  await app.rpc('sessionStatus/mark',{sessionId:failure,action:{type:'unread'}})
  const first=await query('OLD_CHAT_PRIVATE')
  assert.equal(first.totals.requests,2)
  assert.equal(first.totals.waiting,2)
  assert.equal(first.totals.approvals,1)
  assert.equal(first.totals.questions,1)
  assert.equal(first.totals.errors,1)
  assert.equal(first.totals.tickets,0)
  assert.deepEqual(first.items.find(row=>row.id===question).waiting,['question'])
  assert.deepEqual(first.items.find(row=>row.id===approval).waiting,['approval'])
  assert.equal(first.items.find(row=>row.id===failure).error,true)
  assert.equal(first.items.find(row=>row.id===failure).unread,true)
  check('跨项目两项原生请求和一次失败，另计当前 Kun',{ordinary:first.totals,combined:first.combined})
  const {active}=await snapshot()
  await kun('new',{id:active})
  assert.notEqual((await snapshot()).active,active)
  await kun('clear')
  const second=await query('NEW_CHAT')
  assert.equal(leaked,false)
  assert.equal(second.items.find(row=>row.id===failure).unread,true)
  check('两次查看状态后，未打开的原会话仍为未读',{preserved:true})
  assert.deepEqual(second.totals,first.totals)
  check('新对话和清面板保留原生请求，未注入旧正文',{ordinary:second.totals})
  const queue=app.page.getByRole('region',{name:'Pending requests across sessions'})
  const click=name=>queue.getByRole('button',{name,exact:true}).click()
  await click('Allow once')
  await settled(approval)
  const decisions=async()=>(await events(approval)).filter(event=>event.type==='approval/decided')
  assert.equal((await decisions()).length,1)
  const approved=await query('APPROVED')
  assert.equal(approved.totals.requests,1)
  await ask(approval,'approval')
  assert.equal((await decisions()).length,1)
  await click('Reject')
  await settled(approval)
  assert.equal((await decisions()).length,2)
  assert.equal((await decisions())[0].data.outcome,'allowed-once')
  assert.equal((await decisions())[1].data.outcome,'rejected')
  check('允许一次后同一操作重新请求，拒绝第二次',{decisions:2,afterFirst:approved.totals})
  await click('Include synthetic mirror')
  await click('Submit answer')
  await settled(question)
  // The shipped blocking tool writes the selected answer to its result.
  // Only timed calls are tracked by the continued-question projection.
  const questionEvents=await events(question)
  const askId=questionEvents.find(e=>e.type==='tool/call' && e.data.name==='ask_user_question')?.data.callId
  assert.ok(askId)
  const replies=questionEvents.filter(e=>e.type==='tool/result' && e.data.message.toolCallId===askId)
  assert.equal(replies.length,1)
  const answer=JSON.parse(text(replies[0].data.message.content)).answers
  assert.deepEqual(answer,[{id:'fixture-question',selected:['Include synthetic mirror']}])
  const final=await query('SETTLED')
  assert.equal(final.totals.requests,0)
  assert.equal(final.totals.waiting,0)
  assert.equal(final.totals.errors,1)
  check('目标原生记录仅有选定答案，待处理清零且保留独立错误',{answer,ordinary:final.totals,combined:final.combined})
} catch (error) {
  app.proof.errors.push(app.safe(error.message))
  console.error(app.safe(error.stack))
  if(results.length)app.proof.last=results.at(-1).totals
  process.exitCode=1
} finally {
  if(app.page) await Promise.allSettled(startedSessions.map(sessionId=>api('session/cancel',{sessionId})))
  app.proof.requests=app.requests
  app.proof.elapsedMs=Date.now()-started
  await app.finish()
  await app.save('status-web')
}
