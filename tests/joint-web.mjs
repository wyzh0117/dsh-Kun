// Real DSH Web host. The loopback model only supplies reproducible prompts
// and return values. Native queue placement and delivery hashes are observed.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir,writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { environment,until,sha } from './native-harness.mjs'
import { call,text } from './requests-provider.mjs'

const [archive,out]=process.argv.slice(2)
const jobs=new Map(), gates=new Map()
const block=name=>{
  const gate=Promise.withResolvers()
  gates.set(name,gate)
  return gate
}
let stage,chat
const start=Date.now()
async function reply(body) {
  const messages=body.messages
  const index=messages.findLastIndex(m=>m.role==='user' && /ROUTE_\w+/u.test(text(m.content)))
  const tag=text(messages[index]?.content).match(/ROUTE_(\w+)/)?.[1]
  const result=messages.slice(index+1).findLast(m=>m.role==='tool')
  const job=jobs.get(tag)
  if (job) {
    if (!result) return call('kun_dispatch',job.input)
    job.result=text(result.content)
    return {content:'已记录本次处理结果。'}
  }
  const gate=gates.get(tag)
  if (gate && !gate.began) {
    gate.began=true
    await gate.promise
  }
  if (tag==='START' && !result) return call('bash',{command:'printf ready',description:'记录处理进度'})
  if (tag==='ISSUE' && !result) return call('present',{files:[{path:'invoice.txt',description:'合成票据'}]})
  if (tag==='ISSUE') return {content:'仅在开单会话内保留的说明。'}
  if (tag==='LATER') return {content:'下轮说明已补齐。'}
  return {content:'两次补充均已采用，净额 18 元。'}
}
const E=await environment({archive,out,reply,language:'zh'})
const {check,proof,snapshot}=E
const wait=(label,pred)=>until(label,async()=>pred(await snapshot()),45000)
const received=async id=>(await E.events(id)).filter(e=>e.type==='user/message' && e.data.source.kind==='user')
const complete=t=>wait('回执 '+t.title,s=>s.tasks.find(row=>row.id===t.id && row.status==='completed'))
const ask=async(tag,input,goal='请按本次授权处理。')=>{
  const job={input}
  jobs.set(tag,job)
  const id=randomUUID()
  await E.kun('send',{message:{id,chatId:chat,mode:'queue',text:'ROUTE_'+tag+' '+goal}})
  await wait(tag,s=>s.tasks.some(t=>t.id===id && t.status==='completed'))
  const rows=(await snapshot()).tasks.filter(t=>t.originId===id)
  assert.ok(rows.length<=1)
  return {action:id,row:rows[0],result:job.result}
}
const summary=t=>({id:t.id,ticketId:t.ticketId,continues:t.continues,actual:t.actual,accepted:t.acceptedSeq,
  message:t.messageSeq,turn:t.turn,reply:t.evidence?.replySeq,ambiguous:!!t.evidence?.ambiguous})
try {
  stage='新项目边界'
  await E.start()
  await E.kun('index',{enabled:false})
  const first=await E.makeProject()
  const secondPath=join(E.root,'second')
  await mkdir(secondPath)
  const second=await E.makeProject(secondPath)
  const a={sessionId:await E.create(first,'核对员'),workspaceId:first}
  const b={sessionId:await E.create(second,'核对员'),workspaceId:second}
  const before=await snapshot()
  chat=before.active
  proof.participants={a,b,chat}
  const absent=await ask('ABSENT',{workspaceId:randomUUID(),text:'尚不存在的项目。'})
  assert.equal(absent.row,undefined)
  assert.match(absent.result,/新建 Workspace 须先询问用户/)
  const after=await snapshot()
  assert.deepEqual(after.workspaces.map(w=>w.id).sort(),before.workspaces.map(w=>w.id).sort())
  assert.equal(after.sessions.length,before.sessions.length)
  check('T03 未知项目明确返回先询问，零建项、零建会话、零委托',{action:absent.action,workspaces:after.workspaces.length})

  stage='同一委托的插话和排队'
  const gate=block('START')
  const {row:job}=await ask('OPEN',{...a,title:'净额核对',text:'ROUTE_START 请核实初稿。'})
  await until('核对员开始处理',()=>gate.began,30000)
  const {row:update}=await ask('EDIT',{continueTaskId:job.id,mode:'steer',text:'ROUTE_CORRECT 以本期结算为准。'})
  const {row:more}=await ask('PLUS',{continueTaskId:update.id,mode:'steer',text:'ROUTE_CORRECTED 请合并两份更正，报告净额。'})
  const {row:later}=await ask('NEXT',{continueTaskId:more.id,mode:'queue',text:'ROUTE_LATER 下轮补充说明。'})
  const live=await snapshot()
  const inFlight=[job,update,more,later].map(row=>live.tasks.find(t=>t.id===row.id))
  assert.ok(inFlight.every(t=>t.ticketId===job.ticketId && t.sessionId===a.sessionId && t.acceptedSeq!==undefined))
  assert.deepEqual(inFlight.slice(1).map(t=>t.actual),['steer','steer','queue'])
  gate.resolve()
  const finished=await Promise.all(inFlight.map(complete))
  const rows=await received(a.sessionId)
  proof.nativeInputs=rows.map(e=>({request:e.data.source.rpcId,seq:e.seq,text:text(e.data.content)}))
  proof.sharedReceipts=finished.map(summary)
  assert.equal(rows.length,4)
  assert.equal(new Set(finished.slice(0,3).map(t=>t.evidence?.replySeq)).size,1)
  assert.notEqual(finished[3].turn,finished[0].turn)
  assert.ok(finished.every(t=>!t.evidence?.ambiguous && t.evidence?.replySeq))
  for (const t of finished.slice(0,3)) assert.match((await E.kun('result',{id:t.id})).text,/净额 18 元/)
  assert.match((await E.kun('result',{id:later.id})).text,/下轮说明/)
  check('T03 三份同一委托的输入共用原答，队列项进入下一轮',{responses:finished.map(t=>t.evidence.replySeq)})
  assert.equal((await received(b.sessionId)).length,0)

  stage='仅交文件，撤权后另一次不投递'
  const bytes='A12, 18.00\n'
  await writeFile(join(E.project,'invoice.txt'),bytes)
  const issue=await complete((await ask('MAKE',{...a,selection:'原核对员',text:'ROUTE_ISSUE 提交 invoice.txt。'},'请原核对员另开一项提交票据。')).row)
  const file=issue.evidence.files.find(f=>f.kind==='files' && f.digest===sha(bytes))
  assert.ok(file)
  const materials=[{kind:'delivery',taskId:issue.id,path:file.path,seq:file.seq}]
  const copied=await complete((await ask('FILE',{...b,text:'ROUTE_ONLY 核实票据金额。',materials})).row)
  const [receivedFile]=await received(b.sessionId)
  assert.equal(receivedFile.data.source.rpcId,copied.id)
  assert.equal(receivedFile.data.content.find(p=>p.type==='file')?.attachment.attachmentId,'sha256:'+sha(bytes))
  assert.doesNotMatch(text(receivedFile.data.content),/仅在开单会话/)
  await E.api('workspace/archiveSession',{sessionId:a.sessionId})
  await wait('来源归档',s=>!s.sessions.some(r=>r.id===a.sessionId))
  const retry=await ask('AGAIN',{...b,continueTaskId:copied.id,text:'ROUTE_RECHECK 再次交接原票据。',materials})
  assert.match(retry.result,/不可访问|无法核对/)
  assert.equal(retry.row?.acceptedSeq,undefined)
  assert.equal((await received(b.sessionId)).length,1)
  check('T08 跨项目仅送文件，来源归档后第二次无接收，保留已交付事实',{
    from:issue.id,digest:file.digest,to:summary(copied),firstText:text(receivedFile.data.content),
    newAction:retry.action,subsequentMessages:0})
  proof.result='PASS'
} catch(error) {
  proof.result='FAIL'
  proof.failure={stage,message:E.safe(error.message).slice(0,460)}
  console.error(proof.failure)
  process.exitCode=1
} finally {
  for(const gate of gates.values()) gate.resolve()
  proof.requests=E.requests
  proof.ms=Date.now()-start
  try {await E.finish()} finally {await E.save('joint-web')}
}
