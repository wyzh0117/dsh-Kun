// A failed review can be retried while paused. Cancelling that unsent
// retry must not change the previous attempt or its native receipt.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {environment,until} from './native-harness.mjs'
import {call,text} from './requests-provider.mjs'

const [archive,out]=process.argv.slice(2)
function reply({messages}) {
  const i=messages.findLastIndex(m=>m.role==='user' && text(m.content).includes('核对发货清单'))
  if (i<0) return {content:'等待发货清单。'}
  if (!messages.slice(i+1).some(m=>m.role==='tool')) return call('kun_review_result',{verdict:'failed'})
  return {content:'原始清单缺少件数，请先核实。'}
}
const E=await environment({archive,out,language:'zh',width:1280,height:850,reply})
const {button,snapshot,proof,check}=E
const start=Date.now()
const flow=operation=>E.kun('workflow',{operation})
let stage=''
try {
  await E.start()
  await E.open()
  const {page}=E
  page.setDefaultTimeout(12000)
  await button('否').click()
  const {active:chatId}=await snapshot()
  const workspaceId=await E.makeProject()
  const workflowId=randomUUID(),nodeId=randomUUID()
  const node={id:nodeId,title:'发货复核',prompt:'核对发货清单中的件数。',x:0,y:0,workspaceId,
    target:{kind:'new'},expect:'review',delivery:true}
  const create=await flow({type:'create',id:workflowId,name:'发货清单',workspaceId,initial:{chatId,nodes:[node],edges:[]}})
  const workflow=create.workflows.find(w=>w.id===workflowId)
  await flow({type:'start',workflowId,base:JSON.stringify(workflow)})
  stage='T19 原检查未通过，保留本次实际回复'
  const run=async()=> (await snapshot()).flows.runs.find(r=>r.workflowId===workflowId)
  const initial=await until('第一次复核结果',async()=>{
    const current=await run()
    return current?.attempts[0]?.status==='failed' && current
  },30000)
  const previous=initial.attempts[0]
  const receipt=(await snapshot()).tasks.find(t=>t.id===previous.id)
  const messages=async()=>(await E.events(receipt.sessionId)).filter(e=>e.type==='user/message' && e.data.source.kind==='user')
  proof.first={status:receipt.status,reason:receipt.evidence?.reason,review:receipt.evidence?.review,reply:receipt.evidence?.replySeq}
  assert.equal(receipt.status,'completed')
  assert.equal(receipt.evidence.review,'failed')
  const original=await E.kun('result',{id:receipt.id})
  assert.match(original.text,/清单缺少件数/)
  assert.equal((await messages()).length,1)
  const count=E.requests
  check(stage,{run:initial.id,nodeId,id:previous.id,number:previous.number,status:previous.status,sessionId:receipt.sessionId,
    accepted:receipt.acceptedSeq,reply:receipt.evidence.replySeq,body:original.text})
  stage='T10 暂停并申请重试，只停止待发步骤'
  await page.locator('[data-conversation-tabs]').getByRole('tab',{name:'工作流'}).click()
  const editor=page.locator('.kun-flow'),dialog=page.locator('dialog[open]').last()
  await editor.getByLabel('选择工作流',{exact:true}).selectOption(workflowId)
  await button('暂停',editor).click()
  await button('继续',editor).waitFor()
  await button('编辑 发货复核',editor).click()
  await button('重新执行',dialog).click()
  await dialog.waitFor({state:'hidden'})
  const pending=await until('暂停中的待发重试',async()=>{
    const current=await run()
    return current?.status==='paused' && current.retries?.includes(nodeId) && current
  })
  assert.deepEqual(pending.attempts,[previous])
  await button('编辑 发货复核',editor).click()
  await dialog.waitFor({state:'visible'})
  const retry=button('重新执行',dialog)
  await retry.waitFor()
  assert.ok(await retry.isDisabled())
  const cancel=button('停止节点',dialog)
  proof.pending={paused:true,stopVisible:await cancel.isVisible(),priorStatus:previous.status,requests:E.requests}
  assert.equal(proof.pending.stopVisible,true,'missing stop control for a pending retry')
  await cancel.click()
  await dialog.waitFor({state:'hidden'})
  const cancelled=await run()
  assert.deepEqual(cancelled.attempts[0],previous)
  assert.equal(cancelled.attempts.length,2)
  assert.deepEqual(cancelled.retries,[])
  const last=cancelled.attempts[1]
  assert.equal(last.status,'cancelled')
  assert.equal(last.number,2)
  assert.notEqual(last.id,previous.id)
  assert.equal(last.sessionId,undefined)
  assert.equal(last.receiptId,undefined)
  check(stage,{id:last.id,number:last.number,status:last.status,original:cancelled.attempts[0].status,receipts:0})
  stage='T10 恢复和重启后不重新投递，原件仍可查'
  await button('继续',editor).click()
  await button('暂停',editor).waitFor()
  await E.reset()
  await E.start()
  const recovered=await run()
  assert.equal(recovered.id,initial.id)
  assert.equal(recovered.status,'running')
  assert.deepEqual(recovered.attempts,cancelled.attempts)
  assert.equal((await E.kun('result',{id:receipt.id})).text,original.text)
  assert.equal((await messages()).length,1)
  assert.equal(E.requests,count)
  assert.equal((await snapshot()).tasks.filter(t=>t.workflowId===workflowId).length,1)
  await flow({type:'stop',workflowId,runId:initial.id})
  assert.deepEqual((await run()).attempts,cancelled.attempts)
  check(stage,{additionalRequests:E.requests-count,afterRestart:recovered.attempts.map(a=>({id:a.id,status:a.status})),
    messages:1,originalReply:original.text})
  assert.deepEqual(proof.errors,[])
  proof.result='PASS'
} catch(error) {
  proof.result='FAIL'
  proof.detail=E.safe(stage+' · '+error.message).slice(0,550)
  console.log(proof.detail)
  process.exitCode=1
} finally {
  proof.controlledRequests=E.requests
  proof.ms=Date.now()-start
  await E.finish()
  await E.save('retry-stop-web')
}
