import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {verifyWeekly} from '../scripts/verify-weekly.mjs'

const hash=data=>createHash('sha256').update(data).digest('hex')
function periods() {
  const downloads=[]
  const weeks=[1,2].map(i=>{
    const id='question-'+i,run='week-'+i,body='order '+i,sha256=hash(body),bytes=body.length
    const recipients=['stock','review'].map(name=>({
      id:name+i,sessionId:name+i,kind:'workflow',ticketId:run,workflowId:'restock',originId:id,
      status:'completed',acceptedSeq:4,replySeq:30,files:[],
    }))
    recipients[1].files.push({seq:24,digest:sha256,size:bytes})
    downloads.push({taskId:recipients[1].id,seq:24,status:200,sha256,bytes})
    return {id,input:'input'+i,sourceSha256:hash('input'+i),originalUnchanged:true,completion:'settled',
      runs:[{id:run,workflowId:'restock',version:1,attempts:recipients.map(t=>({id:t.id,status:'passed'}))}],
      saved:[{id:'restock'}],tasks:[{id,kind:'chat',status:'completed'},...recipients],
      artifact:{body,bytes,sha256},downloads:downloads.slice()}
  })
  return {weeks}
}

test('cross-period verification checks work and prior receipt identities separately',()=>{
  const proof=periods()
  const w=proof.weeks[1]
  assert.equal(verifyWeekly(proof).length,2)
  const extra={kind:'dispatch',originId:w.id,ticketId:'new',id:'keep',status:'completed',sessionId:'archive',
    acceptedSeq:45,replySeq:56}
  w.tasks.push(extra)
  assert.equal(verifyWeekly(proof).length,2)
  extra.sessionId='review1'
  assert.throws(()=>verifyWeekly(proof),/fresh recipients/)
  extra.ticketId='week-1'
  assert.equal(verifyWeekly(proof).length,2)
  extra.acceptedSeq=18
  assert.throws(()=>verifyWeekly(proof))
  extra.acceptedSeq=45
  extra.sessionId='unrelated'
  assert.throws(()=>verifyWeekly(proof))
  w.tasks.pop()
  w.tasks[1].sessionId='stock1'
  assert.throws(()=>verifyWeekly(proof),/fresh recipients/)
})
